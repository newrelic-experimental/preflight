import { jest } from '@jest/globals';
import {
  createApiHandler,
  computeCrossProcessLiveSessionIds,
  computeCrossProcessTodaySessionIds,
  buildContextReplayEvents,
} from './api-handler.js';
import { spawnSync } from 'node:child_process';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadMcpConfig } from '../../config.js';
import { setActiveUsageReports, type UsageReportsSink } from '../../usage-reports/active.js';
import { LocalAlertEngine } from '../../alerts/local-alert-engine.js';
import { readRulesFile, validateRulesForSave } from '../../alerts/rules-file.js';
import { WeeklySummaryGenerator, getIsoWeekId } from '../../storage/weekly-summary.js';
import {
  ToolSelectionScorer,
  toToolSelectionSummary,
} from '../../metrics/tool-selection-scorer.js';
import { LiveSessionRegistry } from '../../metrics/live-session-registry.js';
import { ModelUsageTracker } from '../../metrics/model-usage-tracker.js';
import { TaskCompletionTracker } from '../../metrics/task-completion-tracker.js';
import type { AiCodingTask } from '../../metrics/task-detector.js';
import { handleGetTaskCompletionRate } from '../../tools/analytics-tools.js';
import { makeUsage } from '../../__test-utils__/token-usage.js';
import { QualityProxyTracker } from '../../metrics/quality-proxy-tracker.js';
import { localStartOfDay, localDateKey } from '../../lib/date.js';
import { WorktreeIdentityResolver } from '../../metrics/git-workspace-identity.js';
import { CostTracker } from '../../metrics/cost-tracker.js';
import { BudgetTracker } from '../../metrics/budget-tracker.js';
import { buildCostForecastFromInputs } from '../../metrics/cost-forecast.js';
import { buildCostTrackerSeed } from '../../metrics/cost-tracker-seed.js';
import { ZERO_QUALITY_PROXY_COUNTS } from '../../metrics/quality-proxy-tracker.js';
import { SessionStore, buildSessionSummary } from '../../storage/session-store.js';

import type { ToolCallRecord } from '../../storage/types.js';
import type { SessionTracker } from '../../metrics/session-tracker.js';
import { SessionTracker as SessionTrackerImpl } from '../../metrics/session-tracker.js';
import type { FullSessionSummary } from '../../storage/session-store.js';
import type { GitWorkspaceReport } from '../../metrics/git-workspace-report.js';
import {
  GitWorkspaceReporter,
  type GitWorkspaceReportWithWindow,
} from '../../metrics/git-workspace-reporter.js';
import { saveAsWriter } from '../../__test-utils__/save-as-writer.js';

jest.mock('../../install/diagnostics.js', () => ({
  runDiagnostics: jest.fn(async () => [
    { check: 'Config valid', status: 'ok', detail: 'ok', fix: undefined },
  ]),
}));

function fakeRes(): {
  res: ServerResponse;
  status: () => number;
  body: () => string;
  headers: () => Record<string, string>;
} {
  let status = 0;
  let body = '';
  const headers: Record<string, string> = {};
  const res = {
    writeHead: (s: number, h?: Record<string, string>) => {
      status = s;
      if (h) Object.assign(headers, h);
    },
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk) body += chunk.toString();
    },
    headersSent: false,
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body, headers: () => headers };
}

describe('api-handler GET /api/session/current', () => {
  it('returns sessionTracker.getMetrics() with efficiencyScore: null when scorer is absent', async () => {
    const fake = { id: 'sess-1', toolCallCount: 5 };
    const handler = createApiHandler({
      sessionTracker: { getMetrics: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
    });
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual({ ...fake, efficiencyScore: null, liveSessions: [] });
  });

  it('includes efficiencyScore from getSessionAverage() when scorer is wired in', async () => {
    const fake = { id: 'sess-2', toolCallCount: 7 };
    const handler = createApiHandler({
      sessionTracker: { getMetrics: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      efficiencyScorer: { getSessionAverage: () => ({ score: 0.78 }) },
    });
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ...fake, efficiencyScore: 0.78, liveSessions: [] });
  });

  it('keeps efficiencyScore null when scorer returns null (no tasks scored yet)', async () => {
    const fake = { id: 'sess-3', toolCallCount: 0 };
    const handler = createApiHandler({
      sessionTracker: { getMetrics: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      efficiencyScorer: { getSessionAverage: () => null },
    });
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ...fake, efficiencyScore: null, liveSessions: [] });
  });

  it('includes a session live only in another process (via localStore buffer) in liveSessions', async () => {
    const fake = { id: 'sess-cross-process', toolCallCount: 2 };
    const now = Date.now();
    const handler = createApiHandler({
      sessionTracker: { getMetrics: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'other-process-session', timestamp: now - 1_000 },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['localStore'],
    });
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { liveSessions: string[] };
    expect(parsed.liveSessions).toContain('other-process-session');
  });

  it('returns 503 with { error, what } body when sessionTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'sessionTracker' });
  });

  it('returns 404 for unknown /api/* routes', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/unknown' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
  });
});

describe('api-handler GET /api/session/today', () => {
  it('returns today sessions as JSON array', async () => {
    const fakeToday = [
      { sessionId: 'sess-1', startTime: Date.now() - 1000, toolCallCount: 5 },
      { sessionId: 'sess-2', startTime: Date.now() - 2000, toolCallCount: 3 },
    ];
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => fakeToday,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/session/today' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeToday);
  });

  it('returns 503 when sessionStore is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/session/today' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/sessions', () => {
  it('returns list of sessions as JSON array, sliced by limit', async () => {
    const fakeSessions = Array.from({ length: 100 }, (_v, i) => ({
      filename: `2026-05-${String(i + 1).padStart(2, '0')}_sess-${i}.json`,
      sessionId: `sess-${i}`,
      date: `2026-05-${String(i + 1).padStart(2, '0')}`,
      toolCallCount: i + 1,
    }));
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => fakeSessions,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions?limit=10' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const result = JSON.parse(body());
    expect(result).toHaveLength(10);
    expect(result[0].sessionId).toBe('sess-90'); // Most recent (highest index)
  });

  it('lists a chat-only session with cost but no tool calls, and hides an idle one', async () => {
    const fakeSessions = [
      { sessionId: 'chat-only', toolCallCount: 0, estimatedCostUsd: 1.5 },
      { sessionId: 'idle', toolCallCount: 0, estimatedCostUsd: 0 },
      { sessionId: 'tools', toolCallCount: 3 },
    ];
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => fakeSessions,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const ids = (JSON.parse(body()) as Array<{ sessionId: string }>).map((s) => s.sessionId);
    expect(ids).toEqual(['chat-only', 'tools']);
  });

  describe('ids filter', () => {
    const makeHandler = () => {
      const fakeSessions = Array.from({ length: 120 }, (_v, i) => ({
        sessionId: `sess-${i}`,
        toolCallCount: i + 1,
      }));
      return createApiHandler({
        sessionStore: {
          loadTodaySessions: () => [],
          listSessions: () => fakeSessions,
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
    };

    it('returns a session outside the newest page when requested by id', async () => {
      const req = { method: 'GET', url: '/api/sessions?ids=sess-0' } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeHandler()(req, res);
      const result = JSON.parse(body()) as Array<{ sessionId: string }>;
      expect(result.map((s) => s.sessionId)).toEqual(['sess-0']);
    });

    it('returns every requested session even past the default limit of 50', async () => {
      const ids = Array.from({ length: 80 }, (_v, i) => `sess-${i}`);
      const req = { method: 'GET', url: `/api/sessions?ids=${ids.join(',')}` } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeHandler()(req, res);
      const result = JSON.parse(body()) as Array<{ sessionId: string }>;
      expect(result).toHaveLength(80);
    });

    it('returns an empty list for an unknown id', async () => {
      const req = { method: 'GET', url: '/api/sessions?ids=nope' } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeHandler()(req, res);
      expect(JSON.parse(body())).toEqual([]);
    });

    const makeLiveHandler = () =>
      createApiHandler({
        sessionStore: {
          loadTodaySessions: () => [],
          listSessions: () => [{ sessionId: 'sess-0', toolCallCount: 1 }],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
        sessionTracker: {
          getMetrics: () => ({
            sessionId: 'live-session',
            sessionName: null,
            sessionStartTime: 1000,
            sessionDurationMs: 500,
            toolCallCount: 3,
          }),
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      });

    it('leaves out the live session when its id is not requested', async () => {
      const req = { method: 'GET', url: '/api/sessions?ids=sess-0' } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeLiveHandler()(req, res);
      const result = JSON.parse(body()) as Array<{ sessionId: string }>;
      expect(result.map((s) => s.sessionId)).toEqual(['sess-0']);
    });

    it('includes the live session when its id is requested', async () => {
      const req = {
        method: 'GET',
        url: '/api/sessions?ids=sess-0,live-session',
      } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeLiveHandler()(req, res);
      const result = JSON.parse(body()) as Array<{ sessionId: string }>;
      expect(result.map((s) => s.sessionId)).toEqual(['sess-0', 'live-session']);
    });
  });

  it('uses default limit of 50 when not specified', async () => {
    const fakeSessions = Array.from({ length: 100 }, (_v, i) => ({
      filename: `2026-05-${String(i + 1).padStart(2, '0')}_sess-${i}.json`,
      sessionId: `sess-${i}`,
      date: `2026-05-${String(i + 1).padStart(2, '0')}`,
      toolCallCount: i + 1,
    }));
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => fakeSessions,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result).toHaveLength(50);
  });

  it('caps limit at 500', async () => {
    const fakeSessions = Array.from({ length: 600 }, (_v, i) => ({
      filename: `2026-05-${String((i % 30) + 1).padStart(2, '0')}_sess-${i}.json`,
      sessionId: `sess-${i}`,
      date: `2026-05-${String((i % 30) + 1).padStart(2, '0')}`,
      toolCallCount: i + 1,
    }));
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => fakeSessions,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions?limit=9999' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result).toHaveLength(500);
  });

  it('treats invalid limit as default 50', async () => {
    const fakeSessions = Array.from({ length: 100 }, (_v, i) => ({
      filename: `2026-05-${String(i + 1).padStart(2, '0')}_sess-${i}.json`,
      sessionId: `sess-${i}`,
      date: `2026-05-${String(i + 1).padStart(2, '0')}`,
      toolCallCount: i + 1,
    }));
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => fakeSessions,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions?limit=abc' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result).toHaveLength(50);
  });

  it('returns 503 when sessionStore is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('uses loadAllSessions for /api/sessions list when available', async () => {
    const fakeSessions = Array.from({ length: 5 }, (_v, i) => ({
      sessionId: `sess-${i}`,
      startTime: Date.now(),
      toolCallCount: i + 1,
    }));
    const listSessionsSpy = jest.fn(() => []);
    const loadAllSessionsSpy = jest.fn(() => fakeSessions);
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: listSessionsSpy,
        loadAllSessions: loadAllSessionsSpy,
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(loadAllSessionsSpy).toHaveBeenCalled();
    expect(listSessionsSpy).not.toHaveBeenCalled();
  });

  // The live-session stub appended for the current process's own
  // in-progress session (not yet persisted to disk) must carry its real
  // model, sourced from costTracker.getMetrics().model, so
  // aggregateModelPerformance (History.tsx) doesn't bucket it under
  // "unknown" while the session is still running.
  it('carries the real model on the live-session stub', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadAllSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'live-session-with-model',
          sessionName: null,
          sessionStartTime: 1000,
          sessionDurationMs: 500,
          toolCallCount: 3,
          toolCallCountByTool: { Read: 3 },
          uniqueFilesRead: 1,
          uniqueFilesWritten: 0,
          toolCallTimeline: [],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker: {
        getMetrics: () => ({
          sessionTotalCostUsd: 0.42,
          model: 'claude-sonnet-4-20250514',
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as Array<{ sessionId: string; model: string | null }>;
    const live = result.find((s) => s.sessionId === 'live-session-with-model');
    expect(live).toBeDefined();
    expect(live?.model).toBe('claude-sonnet-4-20250514');
  });

  it('lists a live chat-only session with cost but no tool calls, and hides an idle one', async () => {
    const makeHandler = (sessionId: string, cost: number) =>
      createApiHandler({
        sessionStore: {
          loadTodaySessions: () => [],
          listSessions: () => [],
          loadAllSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
        sessionTracker: {
          getMetrics: () => ({
            sessionId,
            sessionName: null,
            sessionStartTime: 1000,
            sessionDurationMs: 500,
            toolCallCount: 0,
            toolCallCountByTool: {},
            uniqueFilesRead: 0,
            uniqueFilesWritten: 0,
            toolCallTimeline: [],
          }),
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
        costTracker: {
          getMetrics: () => ({ sessionTotalCostUsd: cost, model: 'claude-sonnet-4-20250514' }),
        } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
      });
    const listIds = async (sessionId: string, cost: number): Promise<string[]> => {
      const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
      const { res, body } = fakeRes();
      await makeHandler(sessionId, cost)(req, res);
      return (JSON.parse(body()) as Array<{ sessionId: string }>).map((s) => s.sessionId);
    };

    expect(await listIds('live-chat-only', 0.3)).toEqual(['live-chat-only']);
    expect(await listIds('live-idle', 0)).toEqual([]);
  });

  it('defaults model to null on the live-session stub when costTracker has none', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadAllSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'live-session-no-model',
          sessionName: null,
          sessionStartTime: 1000,
          sessionDurationMs: 500,
          toolCallCount: 3,
          toolCallCountByTool: { Read: 3 },
          uniqueFilesRead: 1,
          uniqueFilesWritten: 0,
          toolCallTimeline: [],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as Array<{ sessionId: string; model: string | null }>;
    const live = result.find((s) => s.sessionId === 'live-session-no-model');
    expect(live).toBeDefined();
    expect(live?.model ?? null).toBeNull();
  });

  it('injects a stub row for a session live only in another process', async () => {
    const now = Date.now();
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadAllSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getLastActivity: () => null,
        getSessionName: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'other-process-session', timestamp: now - 1_000 },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['localStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as Array<{ sessionId: string }>;
    expect(result.some((s) => s.sessionId === 'other-process-session')).toBe(true);
  });

  it('omits unrequested live stub rows when filtering by ids', async () => {
    const now = Date.now();
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadAllSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getLastActivity: () => null,
        getSessionName: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'other-process-session', timestamp: now - 1_000 },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['localStore'],
    });
    const req = { method: 'GET', url: '/api/sessions?ids=someone-else' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body())).toEqual([]);
  });

  it('keeps a session in the list once it goes idle past the 3-minute live window', async () => {
    // An open-but-idle Claude Code window (no tool calls for >3 min)
    // must not vanish from the Today tab's session list — getLiveSessions()
    // would evict it, but getTodaySessionIds() must not.
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadAllSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => ['idle-but-open-today'],
        getLastActivity: () => null,
        getSessionName: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      localStore: {
        peekAllBuffers: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['localStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as Array<{ sessionId: string }>;
    expect(result.some((s) => s.sessionId === 'idle-but-open-today')).toBe(true);
  });
});

describe('api-handler GET /api/sessions/:id', () => {
  it('returns session details when found', async () => {
    const fakeSession = {
      sessionId: 'sess-abc-123',
      startTime: Date.now() - 5000,
      toolCallCount: 10,
      developer: 'alice',
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-abc-123' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-abc-123' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeSession);
  });

  it('returns 404 with error when session not found', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/nonexistent' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
    expect(JSON.parse(body())).toEqual({ error: 'not_found' });
  });

  it('returns 503 when sessionStore is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/sessions/sess-123' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('rejects invalid session IDs with 404', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/../../etc/passwd' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
  });

  it('returns an in-progress shell instead of 404 for a session live only in another process', async () => {
    const now = Date.now();
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'other-process-session', timestamp: now - 1_000 },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['localStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/sessions/other-process-session',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { sessionId: string; outcome: string };
    expect(parsed.sessionId).toBe('other-process-session');
    expect(parsed.outcome).toBe('in progress');
  });

  it('includes modelBreakdown for the current live session when modelUsageTracker is present', async () => {
    const tracker = new ModelUsageTracker();
    tracker.recordUsage(
      'claude-sonnet-5',
      makeUsage({ inputTokens: 1000, outputTokens: 500 }),
      3.2,
    );
    tracker.recordUsage('claude-opus-5', makeUsage({ inputTokens: 200, outputTokens: 100 }), 1.5);
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () =>
          ({
            sessionId: 'sess-live-1',
            sessionName: null,
            sessionNameSource: null,
            sessionStartTime: Date.now() - 1_000,
            sessionDurationMs: 1_000,
            toolCallCount: 2,
            toolCallCountByTool: {},
            toolCallTimeline: [],
          }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      modelUsageTracker: tracker,
    });
    const req = { method: 'GET', url: '/api/sessions/sess-live-1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { modelBreakdown: unknown };
    expect(parsed.modelBreakdown).toEqual(tracker.getRawBreakdown());
    expect(Object.keys(parsed.modelBreakdown as object)).toEqual([
      'claude-sonnet-5',
      'claude-opus-5',
    ]);
  });

  it('omits modelBreakdown for the current live session when modelUsageTracker is absent', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () =>
          ({
            sessionId: 'sess-live-2',
            sessionName: null,
            sessionNameSource: null,
            sessionStartTime: Date.now() - 1_000,
            sessionDurationMs: 1_000,
            toolCallCount: 0,
            toolCallCountByTool: {},
            toolCallTimeline: [],
          }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/sess-live-2' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { modelBreakdown?: unknown };
    expect(parsed.modelBreakdown).toBeUndefined();
  });

  it('attaches qualityProxy (derived from persisted raw counts) to a persisted session with real signals', async () => {
    const fakeSession = {
      sessionId: 'sess-quality-1',
      qualityProxy: {
        totalSignals: 2,
        diffApplyCleanCount: 1,
        diffFailCount: 1,
        testPassCount: 0,
        testFailCount: 0,
        backtrackCount: 0,
        selfCorrectionCount: 0,
      },
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-quality-1' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-quality-1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { qualityProxy?: { diffApplyRate: number | null } };
    expect(parsed.qualityProxy).toBeDefined();
    expect(parsed.qualityProxy?.diffApplyRate).toBeCloseTo(0.5);
  });

  it('does not attach qualityProxy to a persisted session with zero signals (regression guard)', async () => {
    const fakeSession = {
      sessionId: 'sess-abc-999',
      startTime: Date.now() - 5000,
      toolCallCount: 10,
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-abc-999' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-abc-999' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fakeSession);
  });

  it('strips the persisted zero raw counts instead of returning them under qualityProxy', async () => {
    const fakeSession = {
      sessionId: 'sess-quality-zero',
      qualityProxy: {
        totalSignals: 0,
        diffApplyCleanCount: 0,
        diffFailCount: 0,
        testPassCount: 0,
        testFailCount: 0,
        backtrackCount: 0,
        selfCorrectionCount: 0,
      },
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-quality-zero' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-quality-zero' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { qualityProxy?: { diffApplyRate?: number | null } };
    expect(parsed.qualityProxy).toBeUndefined();
  });

  it('attaches qualityProxy and session-filtered toolSelectionScore to the own-live-session branch', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'live1',
          sessionName: null,
          sessionStartTime: 1000,
          sessionDurationMs: 500,
          toolCallCount: 2,
          toolCallCountByTool: { Read: 2 },
          uniqueFilesRead: 1,
          uniqueFilesWritten: 0,
          toolCallTimeline: [],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      qualityProxyTracker: {
        getMetrics: () => ({
          totalSignals: 3,
          diffApplyRate: 1,
          testPassRate: null,
          backtrackCount: 0,
          selfCorrectionCount: 0,
          qualityByTurnBucket: [],
          degradationDetected: false,
          events: [],
        }),
        getRawCounts: () => ({
          totalSignals: 3,
          diffApplyCleanCount: 3,
          diffFailCount: 0,
          testPassCount: 0,
          testFailCount: 0,
          backtrackCount: 0,
          selfCorrectionCount: 0,
        }),
      },
      toolSelectionScorer: {
        scoreSession: (calls: readonly unknown[]) => ({
          score: 0.9,
          totalCalls: calls.length,
          penalizedCalls: 0,
          penalties: [],
          worstOffenders: [],
          redundantReadCount: calls.length,
          repeatedFailureCount: 0,
          unusedOutputCount: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['toolSelectionScorer'],
      toolCallBuffer: {
        getRecords: () => [
          {
            id: '1',
            sessionId: 'live1',
            toolName: 'Read',
            toolUseId: 'u1',
            timestamp: 1,
            durationMs: 1,
            success: true,
          },
          {
            id: '2',
            sessionId: 'other',
            toolName: 'Read',
            toolUseId: 'u2',
            timestamp: 2,
            durationMs: 1,
            success: true,
          },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
    });
    const req = { method: 'GET', url: '/api/sessions/live1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      qualityProxy?: { diffApplyRate: number | null };
      toolSelectionScore?: { score: number; redundantReadCount: number };
    };
    expect(parsed.qualityProxy?.diffApplyRate).toBe(1);
    // Only the 1 record belonging to 'live1' should have been scored, not the 'other' session's record.
    expect(parsed.toolSelectionScore?.redundantReadCount).toBe(1);
  });

  it('reports live-session anti-patterns as one entry per incident, preserving file/count detail', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'live-anti',
          sessionName: null,
          sessionStartTime: 1000,
          sessionDurationMs: 500,
          toolCallCount: 3,
          toolCallCountByTool: { Read: 3 },
          uniqueFilesRead: 1,
          uniqueFilesWritten: 0,
          toolCallTimeline: [],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      antiPatternDetector: {
        getCurrentPatterns: () => [
          { type: 're_reading', file: '/a.ts', readCount: 4, suggestion: 'Consider breaking task' },
          { type: 're_reading', file: '/b.ts', readCount: 5, suggestion: 'Consider breaking task' },
          { type: 'thrashing', file: '/c.ts', iterations: 3, suggestion: 'Try different approach' },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/sessions/live-anti' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      antiPatterns?: Array<{
        type: string;
        file?: string;
        readCount?: number;
        iterations?: number;
      }>;
    };
    expect(parsed.antiPatterns).toEqual([
      { type: 're_reading', file: '/a.ts', readCount: 4 },
      { type: 're_reading', file: '/b.ts', readCount: 5 },
      { type: 'thrashing', file: '/c.ts', iterations: 3 },
    ]);
  });

  it('attaches toolSelectionScore, antiPatterns, and qualityProxy to the registry-synthesized branch', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'mine',
          sessionName: null,
          sessionStartTime: 0,
          sessionDurationMs: 0,
          toolCallCount: 0,
          toolCallCountByTool: {},
          uniqueFilesRead: 0,
          uniqueFilesWritten: 0,
          toolCallTimeline: [],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      liveSessionRegistry: {
        getLiveSessions: () => ['concurrent1'],
        getSessionName: () => null,
      },
      toolSelectionScorer: {
        scoreSession: (calls: readonly unknown[]) => ({
          score: 0.5,
          redundantReadCount: 0,
          repeatedFailureCount: calls.length,
          unusedOutputCount: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['toolSelectionScorer'],
      toolCallBuffer: {
        // 3 consecutive failing `npm test` Bash calls on the same session:
        // enough to trip AntiPatternDetector's stuck_loop threshold AND to
        // produce 3 test_fail QualityProxyTracker signals. Both fields must
        // be computed from this branch's own filtered records, using
        // detector/tracker instances scoped to this one request — not a
        // shared, stateful instance owned by a different (this process's
        // own) session.
        getRecords: () => [
          {
            id: '1',
            sessionId: 'concurrent1',
            toolName: 'Bash',
            toolUseId: 'u1',
            timestamp: 1,
            durationMs: 1,
            success: false,
            command: 'npm test',
            isTestCommand: true,
          },
          {
            id: '2',
            sessionId: 'concurrent1',
            toolName: 'Bash',
            toolUseId: 'u2',
            timestamp: 2,
            durationMs: 1,
            success: false,
            command: 'npm test',
            isTestCommand: true,
          },
          {
            id: '3',
            sessionId: 'concurrent1',
            toolName: 'Bash',
            toolUseId: 'u3',
            timestamp: 3,
            durationMs: 1,
            success: false,
            command: 'npm test',
            isTestCommand: true,
          },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
    });
    const req = { method: 'GET', url: '/api/sessions/concurrent1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      qualityProxy?: { testPassRate: number | null };
      antiPatterns?: Array<{ type: string; repeatCount?: number }>;
      toolSelectionScore?: { repeatedFailureCount: number };
    };
    expect(parsed.toolSelectionScore?.repeatedFailureCount).toBe(3);
    expect(parsed.antiPatterns).toEqual([
      expect.objectContaining({ type: 'stuck_loop', repeatCount: 3 }),
    ]);
    expect(parsed.qualityProxy?.testPassRate).toBe(0);
  });

  it('leaves antiPatterns empty and qualityProxy absent on the registry-synthesized branch when there are no records to analyze', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => ['concurrent-empty'],
        getSessionName: () => null,
      },
      toolCallBuffer: {
        getRecords: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
    });
    const req = { method: 'GET', url: '/api/sessions/concurrent-empty' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { qualityProxy?: unknown; antiPatterns?: unknown[] };
    expect(parsed.antiPatterns).toEqual([]);
    expect(parsed.qualityProxy).toBeUndefined();
  });

  it("remaps a persisted session's toolSelectionMetrics onto toolSelectionScore", async () => {
    const fakeSession = {
      sessionId: 'sess-tool-selection-1',
      toolSelectionMetrics: {
        score: 0.75,
        totalCalls: 4,
        penalizedCalls: 1,
        redundantReadCount: 1,
        repeatedFailureCount: 0,
        unusedOutputCount: 0,
      },
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-tool-selection-1' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-tool-selection-1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      toolSelectionScore?: { score: number; redundantReadCount: number };
    };
    expect(parsed.toolSelectionScore?.score).toBe(0.75);
    expect(parsed.toolSelectionScore?.redundantReadCount).toBe(1);
  });

  it('does not attach toolSelectionScore to a persisted session with no toolSelectionMetrics (regression guard)', async () => {
    const fakeSession = { sessionId: 'sess-no-tool-selection', toolCallCount: 3 };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-no-tool-selection' ? fakeSession : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-no-tool-selection' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { toolSelectionScore?: unknown };
    expect(parsed.toolSelectionScore).toBeUndefined();
  });

  // session.timeline is append-only in processing order, not timestamp
  // order — parallel tool calls can complete (and be pushed) in a different
  // order than they started. SessionActivityStrip reads timeline[0]/[-1] as
  // start/end assuming ascending order, so an unsorted response can produce
  // a negative durationMs and collapse the activity-density bucket count.
  it('sorts an out-of-order persisted session.timeline chronologically before returning it', async () => {
    const outOfOrderTimeline = [
      { timestamp: 300, toolName: 'Read', durationMs: 10, success: true },
      { timestamp: 100, toolName: 'Edit', durationMs: 20, success: true },
      { timestamp: 200, toolName: 'Bash', durationMs: 30, success: true },
    ];
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) =>
          id === 'sess-detail' ? { sessionId: 'sess-detail', timeline: outOfOrderTimeline } : null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-detail' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { timeline: Array<{ timestamp: number }> };
    // Unsorted, this would equal [300, 100, 200] — the raw push order — so
    // timeline[0].timestamp (300) would be greater than timeline[-1].timestamp
    // (200), a negative apparent duration.
    expect(parsed.timeline.map((e) => e.timestamp)).toEqual([100, 200, 300]);
  });

  it('sorts an out-of-order own-live-session toolCallTimeline chronologically before returning it', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'live-timeline',
          sessionName: null,
          sessionStartTime: 100,
          sessionDurationMs: 200,
          toolCallCount: 3,
          toolCallCountByTool: { Read: 3 },
          uniqueFilesRead: 1,
          uniqueFilesWritten: 0,
          // A later-started, earlier-finishing parallel call landed first.
          toolCallTimeline: [
            { timestamp: 300, toolName: 'Read', durationMs: 10, success: true },
            { timestamp: 100, toolName: 'Edit', durationMs: 20, success: true },
            { timestamp: 200, toolName: 'Bash', durationMs: 30, success: true },
          ],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/live-timeline' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { timeline: Array<{ timestamp: number }> };
    expect(parsed.timeline.map((e) => e.timestamp)).toEqual([100, 200, 300]);
  });
});

describe('api-handler GET /api/sessions/:id/replay', () => {
  it('sorts an out-of-order persisted timeline chronologically before returning it', async () => {
    const outOfOrderTimeline = [
      { timestamp: 300, toolName: 'Read', durationMs: 10, success: true },
      { timestamp: 100, toolName: 'Edit', durationMs: 20, success: true },
      { timestamp: 200, toolName: 'Bash', durationMs: 30, success: true },
    ];
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) =>
          id === 'sess-replay' ? { sessionId: 'sess-replay', timeline: outOfOrderTimeline } : null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-replay/replay' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { timeline: Array<{ timestamp: number }> };
    expect(parsed.timeline.map((e) => e.timestamp)).toEqual([100, 200, 300]);
  });

  it('threads agentId onto live-buffer timeline entries so replay can partition by agent', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      toolCallBuffer: {
        getRecords: () => [
          {
            id: '1',
            sessionId: 'sess-agent',
            toolName: 'Bash',
            toolUseId: 'u1',
            timestamp: 1,
            durationMs: 1,
            success: true,
            command: 'npm test',
            agentId: 'agent-a',
          },
          {
            id: '2',
            sessionId: 'sess-agent',
            toolName: 'Bash',
            toolUseId: 'u2',
            timestamp: 2,
            durationMs: 1,
            success: true,
            command: 'npm test',
          },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
    });
    const req2 = { method: 'GET', url: '/api/sessions/sess-agent/replay' } as IncomingMessage;
    const { res: res2, status: status2, body: body2 } = fakeRes();
    await handler(req2, res2);
    expect(status2()).toBe(200);
    const parsed2 = JSON.parse(body2()) as { timeline: Array<{ agentId?: string }> };
    expect(parsed2.timeline[0]?.agentId).toBe('agent-a');
    expect(parsed2.timeline[1]).not.toHaveProperty('agentId');
  });
});

describe('api-handler GET /api/sessions/:sessionId/subagents', () => {
  const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('returns the subagent timeline payload as JSON (200)', async () => {
    const payload = {
      window: { startMs: 100, endMs: 200 },
      peak: { count: 1, atMs: 100 },
      agents: [
        {
          agentId: 'a1111111111111111',
          workflowRunId: null,
          workflowName: null,
          label: 'agent a1111111',
          model: 'claude-opus-4-7',
          startMs: 100,
          endMs: 200,
          durationMs: 100,
          turnCount: 2,
          totalTokens: 430,
          usd: 0.01,
        },
      ],
    };
    const handler = createApiHandler({
      subagentTimeline: {
        getSubagentsForSession: (id: string) => {
          expect(id).toBe(SESSION);
          return payload;
        },
        getAgentCalls: () => ({ calls: [] }),
      },
    });
    const req = {
      method: 'GET',
      url: `/api/sessions/${SESSION}/subagents`,
    } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(payload);
  });

  it('returns 503 unavailable when subagentTimeline dep is absent', async () => {
    const handler = createApiHandler({});
    const req = {
      method: 'GET',
      url: `/api/sessions/${SESSION}/subagents`,
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'subagentTimeline' });
  });
});

describe('api-handler GET /api/sessions/:sessionId/subagents/:agentId/calls', () => {
  const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const AGENT_ID = 'a1111111111111111';

  it("returns ONE subagent's calls as JSON (200), routing sessionId + agentId through", async () => {
    const payload = {
      calls: [
        { toolName: 'Read', timestamp: 100, durationMs: 50, success: true },
        { toolName: 'Bash', timestamp: 200, durationMs: null, success: false },
      ],
    };
    let receivedSession = '';
    let receivedAgent = '';
    const handler = createApiHandler({
      subagentTimeline: {
        getSubagentsForSession: () => ({
          window: { startMs: 0, endMs: 0 },
          agents: [],
          peak: { count: 0, atMs: null },
        }),
        getAgentCalls: (sessionId: string, agentId: string) => {
          receivedSession = sessionId;
          receivedAgent = agentId;
          return payload;
        },
      },
    });
    const req = {
      method: 'GET',
      url: `/api/sessions/${SESSION}/subagents/${AGENT_ID}/calls`,
    } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(payload);
    expect(receivedSession).toBe(SESSION);
    expect(receivedAgent).toBe(AGENT_ID);
  });

  it('matches the /calls route before the /subagents route (does not collapse to the swimlane endpoint)', async () => {
    let calledTimeline = false;
    const handler = createApiHandler({
      subagentTimeline: {
        getSubagentsForSession: () => {
          calledTimeline = true;
          return { window: { startMs: 0, endMs: 0 }, agents: [], peak: { count: 0, atMs: null } };
        },
        getAgentCalls: () => ({ calls: [] }),
      },
    });
    const req = {
      method: 'GET',
      url: `/api/sessions/${SESSION}/subagents/${AGENT_ID}/calls`,
    } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(calledTimeline).toBe(false);
  });

  it('returns 503 unavailable when subagentTimeline dep is absent', async () => {
    const handler = createApiHandler({});
    const req = {
      method: 'GET',
      url: `/api/sessions/${SESSION}/subagents/${AGENT_ID}/calls`,
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'subagentTimeline' });
  });
});

describe('api-handler GET /api/cost', () => {
  it('returns cost and forecast as JSON', async () => {
    const fakeCost = { sessionTotalCostUsd: 0.25, costByModel: { 'claude-sonnet': 0.25 } };
    const fakeForecast = { forecastEndOfDayUsd: 2.5, spentUsd: 0.25 };
    const handler = createApiHandler({
      costTracker: { getMetrics: () => fakeCost } as unknown as Parameters<
        typeof createApiHandler
      >[0]['costTracker'],
      // Fake only carries the two fields this test asserts on; safe because
      // the route just forwards the value from costForecast() as JSON.
      costForecast: (() => fakeForecast) as unknown as Parameters<
        typeof createApiHandler
      >[0]['costForecast'],
    });
    const req = { method: 'GET', url: '/api/cost' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const result = JSON.parse(body());
    expect(result.cost).toEqual(fakeCost);
    expect(result.forecast).toEqual(fakeForecast);
  });

  it('returns heldReason from the real forecast builder', async () => {
    const nowMs = new Date(2024, 0, 3, 14).getTime();
    const handler = createApiHandler({
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0.01 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
      costForecast: () =>
        buildCostForecastFromInputs(
          { sessionSpentUsd: 0.01, sessionStartMs: nowMs - 15_000 },
          nowMs,
        ),
    });
    const req = { method: 'GET', url: '/api/cost' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).forecast.heldReason).toBe("held: under 10 minutes of today's data");
  });

  it('returns null forecast when costForecast is missing', async () => {
    const fakeCost = { sessionTotalCostUsd: 0.25 };
    const handler = createApiHandler({
      costTracker: { getMetrics: () => fakeCost } as unknown as Parameters<
        typeof createApiHandler
      >[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cost' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.cost).toEqual(fakeCost);
    expect(result.forecast).toBeNull();
  });

  it('returns 503 when costTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/cost' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/anti-patterns', () => {
  it('returns anti-patterns as JSON array', async () => {
    const fakePatterns = [
      { type: 're_reading', file: '/a.ts', readCount: 4, suggestion: 'Consider breaking task' },
      { type: 'thrashing', file: '/b.ts', iterations: 3, suggestion: 'Try different approach' },
    ];
    const handler = createApiHandler({
      antiPatternDetector: { getCurrentPatterns: () => fakePatterns } as unknown as Parameters<
        typeof createApiHandler
      >[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/anti-patterns' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakePatterns);
  });

  it('returns 503 when antiPatternDetector is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/anti-patterns' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/retry-alerts', () => {
  it('returns 503 when retryDetector is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/retry-alerts' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns retry detector metrics as JSON, plus a by_session breakdown', async () => {
    const fakeMetrics = {
      alerts: [
        {
          toolName: 'Read',
          occurrences: 4,
          windowSize: 5,
          similarity: 0.9,
          tokensWastedEstimate: 750,
          timestamp: 1700000000000,
          sessionId: 'sess-a',
        },
      ],
      totalTokensWasted: 750,
      totalAlertsEmitted: 1,
      bySession: { 'sess-a': { tokensWasted: 750, alertCount: 1 } },
    };
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
    });
    const req = { method: 'GET', url: '/api/retry-alerts' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const parsed = JSON.parse(body()) as Record<string, unknown>;
    // The raw camelCase bySession map must not leak into the response
    // alongside its formatted by_session replacement — same data, two shapes.
    expect(parsed.bySession).toBeUndefined();
    const { bySession: _bySession, ...expectedMetrics } = fakeMetrics;
    expect(parsed).toEqual({
      ...expectedMetrics,
      by_session: [{ session_id: 'sess-a', tokens_wasted: 750, alert_count: 1 }],
    });
  });

  it('groups by_session across multiple sessions, sorted by tokens wasted', async () => {
    const fakeMetrics = {
      alerts: [
        { toolName: 'Bash', tokensWastedEstimate: 100, sessionId: 'sess-a' },
        { toolName: 'Bash', tokensWastedEstimate: 900, sessionId: 'sess-b' },
        { toolName: 'Read', tokensWastedEstimate: 50, sessionId: 'sess-a' },
        { toolName: 'Read', tokensWastedEstimate: 10, sessionId: null },
      ],
      totalTokensWasted: 1060,
      totalAlertsEmitted: 4,
      bySession: {
        'sess-a': { tokensWasted: 150, alertCount: 2 },
        'sess-b': { tokensWasted: 900, alertCount: 1 },
        unknown: { tokensWasted: 10, alertCount: 1 },
      },
    };
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
    });
    const req = { method: 'GET', url: '/api/retry-alerts' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const json = JSON.parse(body()) as { by_session: Array<Record<string, unknown>> };
    expect(json.by_session).toEqual([
      { session_id: 'sess-b', tokens_wasted: 900, alert_count: 1 },
      { session_id: 'sess-a', tokens_wasted: 150, alert_count: 2 },
      { session_id: 'unknown', tokens_wasted: 10, alert_count: 1 },
    ]);
  });
});

describe('api-handler GET /api/api-failures', () => {
  it('returns 503 when apiFailureTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/api-failures' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns api failure metrics as JSON', async () => {
    const fakeMetrics = {
      totalFailures: 2,
      byErrorType: { rate_limit: 2 },
      byModel: {},
      bySessionPhase: { early: 0, middle: 2, late: 0 },
      totalTokensLost: 0,
      totalEstimatedCostLostUsd: 0,
      meanTimeToRecoveryMs: null,
      throttleAlerts: [],
      recentFailures: [],
      dataAvailable: true,
      note: 'partial data',
    };
    const handler = createApiHandler({
      apiFailureTracker: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['apiFailureTracker'],
    });
    const req = { method: 'GET', url: '/api/api-failures' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('api-handler GET /api/instruction-drift', () => {
  it('returns 503 when instructionDriftTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/instruction-drift' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns instruction drift metrics as JSON', async () => {
    const fakeMetrics = {
      currentPromptHash: 'abc123',
      uniquePromptVariants: 2,
      variantStats: [],
      recentCorrelations: [
        {
          fromHash: 'aaa',
          toHash: 'bbb',
          successRateDelta: -0.15,
          tokensDelta: 6000,
          thrashingDelta: 0.6,
          efficiencyDelta: -0.1,
          verdict: 'degraded',
        },
      ],
      currentVariantSessionCount: 3,
    };
    const handler = createApiHandler({
      instructionDriftTracker: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['instructionDriftTracker'],
    });
    const req = { method: 'GET', url: '/api/instruction-drift' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('api-handler GET /api/collaboration-profile', () => {
  it('returns 503 when collaborationProfiler is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/collaboration-profile' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns developerCount from computeTeamBaseline alongside the profile and team deltas', async () => {
    const handler = createApiHandler({
      collaborationProfiler: {
        computeProfile: () => ({
          classification: 'Power User',
          dimensions: {
            specificity: 0.7,
            autonomy: 0.65,
            correctionRate: 0.5,
            taskComplexity: 0.6,
          },
          sessionCount: 12,
        }),
        compareToTeam: () => ({
          deltas: { specificity: 0, autonomy: 0, correctionRate: 0, taskComplexity: 0 },
        }),
        computeTeamBaseline: () => ({ developerCount: 1 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['collaborationProfiler'],
    });
    const req = { method: 'GET', url: '/api/collaboration-profile' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const parsed = JSON.parse(body());
    expect(parsed.developerCount).toBe(1);
    expect(parsed.classification).toBe('Power User');
  });
});

describe('api-handler GET /api/decision-tree', () => {
  it('returns 503 when decisionTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/decision-tree' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns decision tree metrics as JSON', async () => {
    const fakeMetrics = {
      totalBranches: 4,
      successRate: 0.5,
      failurePoints: [],
      longestFailureStreak: 2,
      firstFailureIndex: 1,
      note: '',
    };
    const handler = createApiHandler({
      decisionTracker: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['decisionTracker'],
    });
    const req = { method: 'GET', url: '/api/decision-tree' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('api-handler GET /api/turn-costs', () => {
  it('returns 503 when turnCostAttributor is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/turn-costs' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns turn cost metrics as JSON', async () => {
    const fakeMetrics = {
      turns: [
        {
          turnId: 't1',
          startTime: 1,
          endTime: 2,
          toolCalls: ['toolu_001', 'toolu_002'],
          toolNames: ['Read', 'Edit'],
          inputTokens: 500,
          outputTokens: 200,
          cacheReadTokens: 0,
          model: 'claude-sonnet-5',
          estimatedCostUsd: 0.02,
          costPerToolCall: 0.01,
        },
      ],
      costByToolType: {},
      totalAttributedCost: 0.02,
      attributionRate: 1,
    };
    const handler = createApiHandler({
      turnCostAttributor: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['turnCostAttributor'],
    });
    const req = { method: 'GET', url: '/api/turn-costs' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('api-handler GET /api/compute-waste', () => {
  it('returns clean status with correct totals when waste is low', async () => {
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => ({ totalTokensWasted: 100 }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
      antiPatternDetector: {
        getCurrentPatterns: () => [
          { type: 'stuck_loop', tokensWasted: 200, command: 'npm test', suggestion: '' },
        ],
        getTotalAntiPatternWaste: () => 200,
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const json = JSON.parse(body()) as Record<string, unknown>;
    expect(json.total_tokens_wasted).toBe(300);
    expect(json.retry_tokens_wasted).toBe(100);
    expect(json.anti_pattern_tokens_wasted).toBe(200);
    expect(json.status).toBe('clean');
    expect((json.breakdown as unknown[]).length).toBe(1);
  });

  it('includes a by_session breakdown sourced from the retry detector alerts', async () => {
    const handler = createApiHandler({
      retryDetector: {
        getMetrics: () => ({
          totalTokensWasted: 300,
          alerts: [{ toolName: 'Bash', tokensWastedEstimate: 300, sessionId: 'sess-a' }],
          bySession: { 'sess-a': { tokensWasted: 300, alertCount: 1 } },
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['retryDetector'],
      antiPatternDetector: {
        getCurrentPatterns: () => [],
        getTotalAntiPatternWaste: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const json = JSON.parse(body()) as { by_session: Array<Record<string, unknown>> };
    expect(json.by_session).toEqual([{ session_id: 'sess-a', tokens_wasted: 300, alert_count: 1 }]);
  });

  it('returns needs_attention when totalTokensWasted >= 2000', async () => {
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => ({ totalTokensWasted: 1500 }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
      antiPatternDetector: {
        getCurrentPatterns: () => [
          { type: 're_reading', tokensWasted: 600, file: '/a.ts', suggestion: '' },
        ],
        getTotalAntiPatternWaste: () => 600,
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const json = JSON.parse(body()) as Record<string, unknown>;
    expect(json.total_tokens_wasted).toBe(2100);
    expect(json.status).toBe('needs_attention');
    expect((json.breakdown as Array<Record<string, unknown>>).length).toBe(1);
    expect((json.breakdown as Array<Record<string, unknown>>)[0].type).toBe('re_reading');
    expect((json.breakdown as Array<Record<string, unknown>>)[0].tokens_wasted).toBe(600);
  });

  it('returns 503 when retryDetector is missing', async () => {
    const handler = createApiHandler({
      antiPatternDetector: {
        getCurrentPatterns: () => [],
        getTotalAntiPatternWaste: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns 503 when antiPatternDetector is missing', async () => {
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => ({ totalTokensWasted: 0 }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns moderate status when totalTokensWasted is in 500-1999 range', async () => {
    const handler = createApiHandler({
      retryDetector: { getMetrics: () => ({ totalTokensWasted: 400 }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['retryDetector'],
      antiPatternDetector: {
        getCurrentPatterns: () => [
          { type: 're_reading', tokensWasted: 200, file: '/a.ts', suggestion: '' },
        ],
        getTotalAntiPatternWaste: () => 200,
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
    });
    const req = { method: 'GET', url: '/api/compute-waste' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const json = JSON.parse(body()) as Record<string, unknown>;
    expect(json.total_tokens_wasted).toBe(600);
    expect(json.status).toBe('moderate');
  });
});

describe('api-handler GET /api/audit', () => {
  it('returns audit log mapped to SPA AuditEntry shape', async () => {
    const ts1 = Date.now() - 5000;
    const ts2 = Date.now() - 1000;
    const fakeAuditLog = [
      {
        timestamp: ts1,
        sessionId: 'session-a',
        action: 'FileRead',
        tool: 'Read',
        detail: 'Read /etc/passwd',
        developer: 'alice',
        securityAlert: { severity: 'high', alertType: 'sensitive_file' },
      },
      {
        timestamp: ts2,
        sessionId: 'session-a',
        action: 'BashCommand',
        tool: 'Bash',
        detail: 'rm -rf /tmp/foo',
        developer: 'alice',
        command: 'rm -rf /tmp/foo',
        securityAlert: { severity: 'critical', alertType: 'destructive_command' },
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual([
      {
        ts: ts1,
        sessionId: 'session-a',
        tool: 'Read',
        target: 'Read /etc/passwd',
        classification: 'sensitive_file',
        severity: 'high',
      },
      {
        ts: ts2,
        sessionId: 'session-a',
        tool: 'Bash',
        target: 'rm -rf /tmp/foo',
        classification: 'destructive_command',
        severity: 'critical',
      },
    ]);
  });

  it("classifies entries without a securityAlert as 'other'", async () => {
    const fakeAuditLog = [
      {
        timestamp: 1700000000000,
        sessionId: null,
        action: 'FileRead',
        tool: 'Read',
        detail: '/some/normal/file.ts',
        developer: 'alice',
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed[0]!.classification).toBe('other');
    expect(parsed[0]!.target).toBe('/some/normal/file.ts');
  });

  it('omits severity when there is no securityAlert', async () => {
    const fakeAuditLog = [
      {
        timestamp: 1700000000000,
        sessionId: null,
        action: 'FileRead',
        tool: 'Read',
        detail: '/some/normal/file.ts',
        developer: 'alice',
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed[0]!.severity).toBeUndefined();
  });

  it('passes through the AuditRecord.id as the DTO id field', async () => {
    const fakeAuditLog = [
      {
        id: 'call-abc123',
        timestamp: 1700000000000,
        sessionId: 'session-a',
        action: 'FileRead',
        tool: 'Read',
        detail: '/some/file.ts',
        developer: 'alice',
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed[0]!.id).toBe('call-abc123');
  });

  it('returns 503 when auditTrailManager is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('carries agentId and agentType through to the DTO when present, and omits them when absent', async () => {
    const fakeAuditLog = [
      {
        timestamp: 1700000000000,
        sessionId: 'session-a',
        action: 'BashCommand',
        tool: 'Bash',
        detail: 'Bash: rm -rf /tmp/x',
        developer: 'alice',
        agentId: 'a9f8',
        agentType: 'workflow',
        securityAlert: { severity: 'critical', alertType: 'destructive_command' },
      },
      {
        timestamp: 1700000001000,
        sessionId: 'session-a',
        action: 'FileRead',
        tool: 'Read',
        detail: '/some/file.ts',
        developer: 'alice',
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed[0]!.agentId).toBe('a9f8');
    expect(parsed[0]!.agentType).toBe('workflow');
    expect(parsed[1]).not.toHaveProperty('agentId');
    expect(parsed[1]).not.toHaveProperty('agentType');
  });

  it('redacts secret-bearing strings in target (formerly detail) before serializing', async () => {
    // Use a Bearer token that matches DEFAULT_REDACTION_PATTERNS (>=20 chars after prefix).
    const secret = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789';
    const fakeAuditLog = [
      {
        timestamp: 1700000000000,
        sessionId: 'session-a',
        action: 'BashCommand',
        tool: 'Bash',
        detail: `Bash: curl -H "Authorization: ${secret}" https://api.example.com`,
        developer: 'alice',
        command: `curl -H "Authorization: ${secret}" https://api.example.com`,
        filePath: '/home/alice/.aws/credentials',
        securityAlert: { severity: 'medium', alertType: 'external_network' },
      },
    ];
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog: () => fakeAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, string>>;
    expect(parsed[0]!.target).not.toContain(secret);
    expect(parsed[0]!.target).toContain('[REDACTED]');
    expect(parsed[0]!.classification).toBe('external_network');
    // command/filePath/developer/action are NOT in the SPA DTO.
    expect(parsed[0]).not.toHaveProperty('command');
    expect(parsed[0]).not.toHaveProperty('filePath');
    expect(parsed[0]).not.toHaveProperty('developer');
    expect(parsed[0]).not.toHaveProperty('action');
  });

  // Regression: the route must bound how many rows it asks getAuditLog()
  // for, rather than always calling it with no argument (which used to mean
  // "return everything").
  it('calls getAuditLog() with a bounded default limit when the query has none', async () => {
    const getAuditLog = jest.fn((_limit?: number): unknown[] => []);
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(getAuditLog).toHaveBeenCalledTimes(1);
    const calledLimit = getAuditLog.mock.calls[0]?.[0] as number | undefined;
    expect(typeof calledLimit).toBe('number');
    expect(calledLimit as number).toBeGreaterThan(0);
  });

  it('clamps an oversized ?limit= query param instead of passing it straight through', async () => {
    const getAuditLog = jest.fn((_limit?: number): unknown[] => []);
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit?limit=999999999' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const calledLimit = getAuditLog.mock.calls[0]?.[0] as number | undefined;
    expect(calledLimit as number).toBeLessThan(999999999);
  });

  it('honors a reasonable explicit ?limit= query param', async () => {
    const getAuditLog = jest.fn((_limit?: number): unknown[] => []);
    const handler = createApiHandler({
      auditTrailManager: { getAuditLog } as unknown as Parameters<
        typeof createApiHandler
      >[0]['auditTrailManager'],
    });
    const req = { method: 'GET', url: '/api/audit?limit=50' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(getAuditLog).toHaveBeenCalledWith(50);
  });
});

describe('api-handler GET /api/weekly', () => {
  it('returns weekly summaries as JSON array', async () => {
    const fakeWeekly = [
      { week: '2026-W22', sessionCount: 5, totalCostUsd: 1.5 },
      { week: '2026-W21', sessionCount: 3, totalCostUsd: 0.8 },
    ];
    const handler = createApiHandler({
      weeklySummaryGenerator: {
        loadRecentWeeks: (count: number) => fakeWeekly.slice(0, count),
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/weekly?count=2' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeWeekly);
  });

  it('uses default count of 12 when not specified', async () => {
    let passedCount = 0;
    const handler = createApiHandler({
      weeklySummaryGenerator: {
        loadRecentWeeks: (count: number) => {
          passedCount = count;
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/weekly' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(passedCount).toBe(12);
  });

  it('caps count at 52', async () => {
    let passedCount = 0;
    const handler = createApiHandler({
      weeklySummaryGenerator: {
        loadRecentWeeks: (count: number) => {
          passedCount = count;
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/weekly?count=365' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(passedCount).toBe(52);
  });

  it('treats invalid count as default 12', async () => {
    let passedCount = 0;
    const handler = createApiHandler({
      weeklySummaryGenerator: {
        loadRecentWeeks: (count: number) => {
          passedCount = count;
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/weekly?count=invalid' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(passedCount).toBe(12);
  });

  it('returns 503 when weeklySummaryGenerator is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/weekly' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/budget', () => {
  it('returns budget status as JSON', async () => {
    const fakeBudgetStatus = {
      sessionSpentUsd: 0.5,
      sessionBudgetUsd: 10,
      sessionPercentUsed: 5,
      dailySpentUsd: 2.0,
      dailyBudgetUsd: 50,
      dailyPercentUsed: 4,
      weeklySpentUsd: 5.0,
      weeklyBudgetUsd: 200,
      weeklyPercentUsed: 2.5,
    };
    const handler = createApiHandler({
      budgetTracker: { getStatus: () => fakeBudgetStatus } as unknown as Parameters<
        typeof createApiHandler
      >[0]['budgetTracker'],
    });
    const req = { method: 'GET', url: '/api/budget' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeBudgetStatus);
  });

  it('returns 503 when budgetTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/budget' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/latency', () => {
  const startOfToday = (): number => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  const persistedLatencyDeps = (): Parameters<typeof createApiHandler>[0] => {
    const startMs = startOfToday();
    return {
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'persisted-1',
            timeline: [
              { timestamp: startMs + 30_000, durationMs: 50, toolName: 'Read', success: true },
              { timestamp: startMs + 60_000, durationMs: 150, toolName: 'Read', success: true },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    };
  };

  it('serves percentiles rehydrated from persisted sessions, not just live tracker state', async () => {
    // A restarted process has an empty tracker but the day's calls are on disk.
    const handler = createApiHandler({
      ...persistedLatencyDeps(),
      latencyTracker: {
        getMetrics: () => ({ overall: null, byTool: {}, slowestCalls: [] }),
      } as unknown as Parameters<typeof createApiHandler>[0]['latencyTracker'],
    });
    const req = { method: 'GET', url: '/api/latency' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const parsed = JSON.parse(body()) as {
      overall: { count: number } | null;
      byTool: Record<string, { count: number } | null>;
    };
    expect(parsed.overall?.count).toBe(2);
    expect(parsed.byTool.Read?.count).toBe(2);
  });

  it('keeps slowestCalls from the live tracker, which has no persisted counterpart', async () => {
    const slowest = [{ toolName: 'Bash', durationMs: 9_000, timestamp: Date.now() }];
    const handler = createApiHandler({
      ...persistedLatencyDeps(),
      latencyTracker: {
        getMetrics: () => ({ overall: null, byTool: {}, slowestCalls: slowest }),
      } as unknown as Parameters<typeof createApiHandler>[0]['latencyTracker'],
    });
    const req = { method: 'GET', url: '/api/latency' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect((JSON.parse(body()) as { slowestCalls: unknown[] }).slowestCalls).toEqual(slowest);
  });

  it('still responds without a latencyTracker, since the store is now the source', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/latency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ overall: null, byTool: {}, slowestCalls: [] });
  });
});

describe('api-handler GET /api/cost-per-outcome', () => {
  it('classifies sessions and returns outcome distribution', async () => {
    const fakeSessions = [
      // failed_attempt: test command ran (testRunCount > 0) but exited non-zero (testPassCount === 0)
      {
        testRunCount: 2,
        testPassCount: 0,
        filesModified: ['src/foo.ts'],
        toolBreakdown: { Edit: 1 },
        toolCallCount: 5,
        estimatedCostUsd: 0.5,
      },
      // bug_fix: tests run, some passed, files modified
      {
        testRunCount: 3,
        testPassCount: 2,
        filesModified: ['src/bar.ts'],
        toolBreakdown: { Edit: 2 },
        toolCallCount: 8,
        estimatedCostUsd: 0.8,
      },
      // documentation: only .md modified
      {
        testRunCount: 0,
        testPassCount: 0,
        filesModified: ['README.md'],
        toolBreakdown: { Edit: 1 },
        toolCallCount: 4,
        estimatedCostUsd: 0.2,
      },
    ];
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        // Each session ran for the last minute, wholly inside the window.
        loadAllSessions: () =>
          fakeSessions.map((f) => ({ ...f, startTime: Date.now() - 60_000, endTime: Date.now() })),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-outcome?days=7' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    const result = JSON.parse(body());
    expect(result.outcomeDistribution.failed_attempt.count).toBe(1);
    expect(result.outcomeDistribution.bug_fix.count).toBe(1);
    expect(result.outcomeDistribution.documentation.count).toBe(1);
    expect(result.totalTasks).toBe(3);
    // wasteRatio = 0.50 / 1.50 = 0.3333
    expect(result.wasteRatio).toBeCloseTo(0.3333, 2);
  });

  it('clamps the days parameter to [1,365]', async () => {
    let receivedSince: Date | undefined;
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: (opts?: { since?: Date }) => {
          receivedSince = opts?.since;
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-outcome?days=9999' } as IncomingMessage;
    const { res } = fakeRes();
    await handler(req, res);
    expect(receivedSince).toBeInstanceOf(Date);
    const ageMs = Date.now() - (receivedSince as Date).getTime();
    // Clamped to 365 days
    expect(ageMs).toBeLessThanOrEqual(366 * 86_400_000);
    expect(ageMs).toBeGreaterThanOrEqual(364 * 86_400_000);
  });

  it('returns 503 when sessionStore.loadAllSessions is missing', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-outcome' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it("excludes a session whose real startTime falls outside the local N-day window, even when loadAllSessions' own (looser) pre-filter returns it", async () => {
    const days = 7;
    // Matches the route's own local-day-aligned window computation, so this
    // test exercises the real boundary rather than an arbitrary offset.
    const windowStartMs = localStartOfDay() - (days - 1) * 86_400_000;
    const outsideSession = {
      startTime: windowStartMs - 60_000, // just before the local window starts
      testRunCount: 0,
      testPassCount: 0,
      filesModified: [],
      toolBreakdown: {},
      toolCallCount: 1,
      estimatedCostUsd: 5,
    };
    const insideSession = {
      startTime: windowStartMs + 60_000, // just after the local window starts
      testRunCount: 0,
      testPassCount: 0,
      filesModified: [],
      toolBreakdown: {},
      toolCallCount: 1,
      estimatedCostUsd: 1,
    };
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        // Simulates loadAllSessions()'s own UTC-anchored filename-date
        // pre-filter (session-store.ts) being looser than the local window
        // and returning both sessions regardless.
        loadAllSessions: () => [outsideSession, insideSession],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: `/api/cost-per-outcome?days=${days}` } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Only the in-window session counts — without an explicit startTime
    // check, a raw rolling `since` instant would pass straight through, so a
    // session outside the intended local window (but inside the looser
    // pre-filter) would leak into the total.
    expect(result.totalTasks).toBe(1);
    expect(result.totalCost).toBeCloseTo(1);
  });
});

describe('api-handler GET /api/cost-per-tool', () => {
  it('returns 503 when turnCostAttributor is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/cost-per-tool' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('scopes to one session via ?sessionId= without merging persisted data', async () => {
    const fakeMetrics = {
      turns: [],
      costByToolType: { Read: { totalCost: 0.01, callCount: 1, avgCost: 0.01 } },
      costBySkill: {},
      totalAttributedCost: 0.01,
      attributionRate: 1,
    };
    let receivedSessionId: string | undefined;
    const handler = createApiHandler({
      turnCostAttributor: {
        getMetrics: (sessionId?: string) => {
          receivedSessionId = sessionId;
          return fakeMetrics;
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool?sessionId=sess-x' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(receivedSessionId).toBe('sess-x');
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });

  it("merges another today session's persisted buckets into the live totals, excluding the process's own session id", async () => {
    const liveMetrics = {
      turns: [],
      costByToolType: { Read: { totalCost: 0.01, callCount: 1, avgCost: 0.01 } },
      costBySkill: {
        unslop: {
          callCount: 1,
          attributedCallCount: 1,
          totalCost: 0.02,
          avgCost: 0.02,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          totalDurationMs: 200,
          tokens: 150,
        },
      },
      totalAttributedCost: 0.03,
      attributionRate: 1,
    };
    const ownSession = {
      sessionId: 'own-session',
      attribution: {
        buckets: { tool: { Read: { costUsd: 999, tokens: 0, count: 999, durationMs: 0 } } },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    };
    const otherSession = {
      sessionId: 'other-session',
      estimatedCostUsd: 0.4,
      attribution: {
        buckets: {
          tool: { Read: { costUsd: 0.05, tokens: 0, count: 2, durationMs: 0 } },
          skill: { unslop: { costUsd: 0.01, tokens: 40, count: 1, durationMs: 100 } },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    };
    const handler = createApiHandler({
      sessionTracker: { getMetrics: () => ({ sessionId: 'own-session' }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      turnCostAttributor: {
        getMetrics: () => liveMetrics,
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => [ownSession, otherSession],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0.5 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // own-session's bucket (cost 999) must never be folded in — only
    // other-session's.
    expect(result.costByToolType.Read.callCount).toBe(3);
    expect(result.costByToolType.Read.totalCost).toBeCloseTo(0.06, 10);
    expect(result.costByToolType.Read.avgCost).toBeCloseTo(0.02, 10);
    expect(result.costBySkill.unslop).toEqual({
      callCount: 2,
      attributedCallCount: 1,
      totalCost: 0.03,
      avgCost: 0.015,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 300,
      tokens: 190,
    });
    // Recomputed cost-based rate, not the live tracker's tool-call-based one
    // (liveMetrics.attributionRate: 1): attributed = live 0.03 + other
    // session's tool bucket 0.05 = 0.08; total = costTracker's session total
    // 0.5 + other session's estimatedCostUsd 0.4 = 0.9.
    expect(result.totalAttributedCost).toBeCloseTo(0.08, 10);
    expect(result.attributionRate).toBeCloseTo(0.08 / 0.9, 10);
  });

  it('does not double-count a session this --local process already holds live (persisted copy of a drained session)', async () => {
    const liveMetrics = {
      turns: [],
      costByToolType: { Read: { totalCost: 0.01, callCount: 1, avgCost: 0.01 } },
      costBySkill: {
        unslop: {
          callCount: 1,
          attributedCallCount: 1,
          totalCost: 0.02,
          avgCost: 0.02,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          totalDurationMs: 200,
          tokens: 150,
        },
      },
      totalAttributedCost: 0.03,
      attributionRate: 1,
    };
    // Already reflected in liveMetrics above (this --local process drained
    // sess-live) — its persisted copy must not be folded in again.
    const liveSession = {
      sessionId: 'sess-live',
      attribution: {
        buckets: { tool: { Read: { costUsd: 999, tokens: 0, count: 999, durationMs: 0 } } },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    };
    const otherSession = {
      sessionId: 'sess-other',
      estimatedCostUsd: 0.4,
      attribution: {
        buckets: {
          tool: { Read: { costUsd: 0.05, tokens: 0, count: 2, durationMs: 0 } },
          skill: { unslop: { costUsd: 0.01, tokens: 40, count: 1, durationMs: 100 } },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    };
    const handler = createApiHandler({
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'local-1790000000000' }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
        getTodaySessionIds: () => ['sess-live'],
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      turnCostAttributor: {
        getMetrics: () => liveMetrics,
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => [liveSession, otherSession],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0.5 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // sess-live's bucket (cost 999) must never be folded in — only
    // other-session's, exactly as in the own-session-id test above, but here
    // the excluded session's id differs from the server's synthetic own id.
    expect(result.costByToolType.Read.callCount).toBe(3);
    expect(result.costByToolType.Read.totalCost).toBeCloseTo(0.06, 10);
    expect(result.costByToolType.Read.avgCost).toBeCloseTo(0.02, 10);
    expect(result.totalAttributedCost).toBeCloseTo(0.08, 10);
    expect(result.attributionRate).toBeCloseTo(0.08 / 0.9, 10);
  });

  it('returns 503 for ?days= when sessionStore.loadAllSessions is missing', async () => {
    const handler = createApiHandler({
      turnCostAttributor: {
        getMetrics: () => ({
          turns: [],
          costByToolType: {},
          costBySkill: {},
          totalAttributedCost: 0,
          attributionRate: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool?days=7' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('?days= builds costByToolType/costBySkill from loadAllSessions alone, reporting attribution coverage', async () => {
    const attributedSession = {
      sessionId: 'attributed',
      startTime: Date.now() - 2 * 86_400_000,
      estimatedCostUsd: 1,
      toolCallCount: 5,
      attribution: {
        buckets: {
          tool: { Read: { costUsd: 0.5, tokens: 200, count: 4, durationMs: 100 } },
          skill: { unslop: { costUsd: 0.1, tokens: 50, count: 1, durationMs: 20 } },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    };
    // No `attribution` field at all — a pre-attribution historical session.
    const unattributedSession = {
      sessionId: 'unattributed',
      startTime: Date.now() - 3 * 86_400_000,
      estimatedCostUsd: 2,
      toolCallCount: 1,
    };
    const handler = createApiHandler({
      turnCostAttributor: {
        getMetrics: () => {
          throw new Error('windowed path must not read the live tracker');
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => {
          throw new Error('windowed path must not read loadTodaySessions');
        },
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => {
          return [attributedSession, unattributedSession];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool?days=7' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.turns).toEqual([]);
    expect(result.costByToolType.Read).toEqual({
      totalCost: 0.5,
      callCount: 4,
      avgCost: 0.125,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      tokens: 200,
    });
    expect(result.costBySkill.unslop.totalCost).toBe(0.1);
    expect(result.attributedSessionCount).toBe(1);
    expect(result.totalSessionCount).toBe(2);
    expect(result.totalAttributedCost).toBeCloseTo(0.5, 10);
    // totalCost basis is the sum of every window session's estimatedCostUsd
    // (1 + 2 = 3), not just the attributed session's — matches the
    // unwindowed path's cost-based (not call-based) attributionRate.
    expect(result.attributionRate).toBeCloseTo(0.5 / 3, 10);
  });

  it('clamps ?days= to [1,90], same as GET /api/usage-insights', async () => {
    const handler = createApiHandler({
      turnCostAttributor: {
        getMetrics: () => ({
          turns: [],
          costByToolType: {},
          costBySkill: {},
          totalAttributedCost: 0,
          attributionRate: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => {
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool?days=9999' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const result = JSON.parse(body());
    expect(result.totalSessionCount).toBe(0);
    expect(result.attributedSessionCount).toBe(0);
  });

  it('applies an exact startTime cutoff on top of the widened loadAllSessions() fetch', async () => {
    const inWindow = {
      sessionId: 'in',
      startTime: Date.now() - 2 * 86_400_000,
      estimatedCostUsd: 1,
    };
    // Simulates loadAllSessions()'s own coarse day-prefix pre-filter
    // over-returning a session older than the requested window.
    const outOfWindow = {
      sessionId: 'out',
      startTime: Date.now() - 10 * 86_400_000,
      estimatedCostUsd: 5,
    };
    const handler = createApiHandler({
      turnCostAttributor: {
        getMetrics: () => ({
          turns: [],
          costByToolType: {},
          costBySkill: {},
          totalAttributedCost: 0,
          attributionRate: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => [inWindow, outOfWindow],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/cost-per-tool?days=7' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).totalSessionCount).toBe(1);
  });
});

describe('api-handler GET /api/usage-insights', () => {
  it('returns 503 when sessionStore.loadAllSessions is missing', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('defaults to a 7-day window and returns computeUsageInsights output', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => [
          {
            sessionId: 's1',
            startTime: Date.now() - 86_400_000,
            estimatedCostUsd: 2,
            toolCallCount: 1,
            durationMs: 0,
            subagentCostUsd: 0,
            tokensInput: 0,
            tokensOutput: 0,
            tokensCacheRead: 0,
            tokensCacheCreation: 0,
            toolBreakdown: {},
            antiPatterns: [],
          },
        ],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.windowDays).toBe(7);
    expect(result.totalCostUsd).toBe(2);
    expect(result.sessionCount).toBe(1);
  });

  it('clamps the days parameter to [1,90]', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => {
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights?days=9999' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const result = JSON.parse(body());
    expect(result.windowDays).toBe(90);
  });

  it('clamps a sub-1 or non-numeric days parameter up to 1', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights?days=0' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).windowDays).toBe(1);
  });

  it('window=today scopes to local midnight, not a rolling 24h window', async () => {
    const todayStart = localStartOfDay();
    const sinceLastMidnight = { sessionId: 'today', startTime: todayStart + 60_000 };
    // 20h before now but before local midnight — must be excluded even though
    // it falls inside a rolling 24h window.
    const beforeMidnight = { sessionId: 'yesterday', startTime: todayStart - 4 * 3_600_000 };
    let receivedSince: Date | undefined;
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: (opts?: { since?: Date }) => {
          receivedSince = opts?.since;
          return [
            {
              ...sinceLastMidnight,
              estimatedCostUsd: 2,
              toolCallCount: 1,
              durationMs: 0,
              subagentCostUsd: 0,
              tokensInput: 0,
              tokensOutput: 0,
              tokensCacheRead: 0,
              tokensCacheCreation: 0,
              toolBreakdown: {},
              antiPatterns: [],
            },
            {
              ...beforeMidnight,
              estimatedCostUsd: 100,
              durationMs: 0,
              subagentCostUsd: 0,
              tokensInput: 0,
              tokensOutput: 0,
              tokensCacheRead: 0,
              tokensCacheCreation: 0,
              toolBreakdown: {},
              antiPatterns: [],
            },
          ];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights?window=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    // The fetch reaches back past local midnight, so no file dated today is skipped.
    expect((receivedSince as Date).getTime()).toBeLessThan(todayStart);
    const result = JSON.parse(body());
    expect(result.windowDays).toBe(1);
    expect(result.sessionCount).toBe(1);
    expect(result.totalCostUsd).toBe(2);
  });

  it.each([
    ['/api/usage-insights?window=today', 1],
    ['/api/usage-insights?days=7', 7],
    ['/api/cost-per-tool?days=7', 7],
    ['/api/usage-insights?days=9999', 90],
    ['/api/cost-per-tool?days=9999', 90],
  ])(
    '%s loads files written since its first local midnight, or dated a day before',
    async (url, days) => {
      jest.useFakeTimers({ now: new Date(2026, 5, 10, 15).getTime(), doNotFake: ['nextTick'] });
      const loadAllSessions = jest.fn(() => []);
      const handler = createApiHandler({
        turnCostAttributor: {} as Parameters<typeof createApiHandler>[0]['turnCostAttributor'],
        sessionStore: { loadAllSessions } as unknown as Parameters<
          typeof createApiHandler
        >[0]['sessionStore'],
      });
      await handler({ method: 'GET', url } as IncomingMessage, fakeRes().res);
      jest.useRealTimers();
      const startMs = new Date(2026, 5, 10 - (days - 1)).getTime();
      expect(loadAllSessions).toHaveBeenCalledWith({
        since: new Date(startMs - 86_400_000),
        includeModifiedSince: new Date(startMs),
      });
    },
  );

  it('window=today also loads older-dated session files modified since local midnight', async () => {
    let receivedOpts: { since?: Date; includeModifiedSince?: Date } | undefined;
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: (opts?: { since?: Date; includeModifiedSince?: Date }) => {
          receivedOpts = opts;
          return [];
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/usage-insights?window=today' } as IncomingMessage;
    const { res } = fakeRes();
    await handler(req, res);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    expect(receivedOpts?.includeModifiedSince?.getTime()).toBe(startOfToday.getTime());
  });

  it('window=today takes precedence over days, which stays unaffected when omitted', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
        loadAllSessions: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/usage-insights?window=today&days=30',
    } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).windowDays).toBe(1);
  });
});

describe('api-handler /api/alerts/rules', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const RULE = {
    id: 'daily',
    name: 'Daily spend',
    type: 'budget.daily',
    severity: 'warning',
    threshold: 80,
  };

  function makeRulesPath(content?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-rules-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'alerts', 'rules.json');
    if (content !== undefined) {
      fs.mkdirSync(path.dirname(filePath));
      fs.writeFileSync(filePath, content);
    }
    return filePath;
  }

  function makeHandler(rulesPath: string | undefined) {
    const engine = new LocalAlertEngine();
    const handler = createApiHandler({
      alertEngine: engine,
      alertRulesPath: rulesPath,
    } as unknown as Parameters<typeof createApiHandler>[0]);
    return { engine, handler };
  }

  async function call(
    handler: ReturnType<typeof createApiHandler>,
    method: 'GET' | 'POST',
    body?: unknown,
  ) {
    const req = Readable.from(
      body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
    ) as unknown as IncomingMessage;
    req.method = method;
    req.url = '/api/alerts/rules';
    const { res, status, body: out } = fakeRes();
    await handler(req, res);
    return { status: status(), json: JSON.parse(out()) as Record<string, unknown> };
  }

  it('GET returns the engine rule statuses and the file state', async () => {
    const rulesPath = makeRulesPath(JSON.stringify([RULE]));
    const { engine, handler } = makeHandler(rulesPath);
    engine.loadRules(readRulesFile(rulesPath).rules);
    const { status, json } = await call(handler, 'GET');
    expect(status).toBe(200);
    expect(json.rules).toMatchObject([{ id: 'daily', firing: false }]);
    expect(json.file).toMatchObject({ invalid: [], unparseable: false });
  });

  it('GET and POST return 404 when the alert engine is missing', async () => {
    const handler = createApiHandler({});
    expect((await call(handler, 'GET')).status).toBe(404);
    expect((await call(handler, 'POST', { rules: [] })).status).toBe(404);
  });

  it('POST writes the rules, reloads the engine and returns the new revision', async () => {
    const rulesPath = makeRulesPath(JSON.stringify([RULE]));
    const { engine, handler } = makeHandler(rulesPath);
    const before = (await call(handler, 'GET')).json.file as { revision: string };
    const edited = { ...RULE, threshold: 90 };
    const { status, json } = await call(handler, 'POST', {
      revision: before.revision,
      rules: [edited],
    });
    expect(status).toBe(200);
    const onDisk = JSON.parse(fs.readFileSync(rulesPath, 'utf-8')) as Array<{ threshold: number }>;
    expect(onDisk[0]!.threshold).toBe(90);
    expect(json.revision).toBe(readRulesFile(rulesPath).revision);
    expect(engine.getRuleStatuses()[0]).toMatchObject({ id: 'daily', threshold: 90 });
    expect(fs.statSync(rulesPath).mode & 0o777).toBe(0o600);
  });

  it('POST creates the file and its folder when none exists', async () => {
    const rulesPath = makeRulesPath();
    const { handler } = makeHandler(rulesPath);
    const { revision } = (await call(handler, 'GET')).json.file as { revision: string };
    expect((await call(handler, 'POST', { revision, rules: [RULE] })).status).toBe(200);
    expect(readRulesFile(rulesPath).rules).toHaveLength(1);
  });

  it('POST rejects with 409 stale_revision when the file changed since the page loaded', async () => {
    const rulesPath = makeRulesPath(JSON.stringify([RULE]));
    const { handler } = makeHandler(rulesPath);
    const { revision } = (await call(handler, 'GET')).json.file as { revision: string };
    fs.writeFileSync(rulesPath, JSON.stringify([{ ...RULE, threshold: 50 }]));
    const { status, json } = await call(handler, 'POST', { revision, rules: [RULE] });
    expect(status).toBe(409);
    expect(json.error).toBe('stale_revision');
    expect(readRulesFile(rulesPath).rules[0]).toMatchObject({ threshold: 50 });
  });

  it('POST rejects with 409 file_not_editable and leaves a file holding an invalid rule alone', async () => {
    const original = JSON.stringify([RULE, { id: 'bad', type: 'nope' }]);
    const rulesPath = makeRulesPath(original);
    const { handler } = makeHandler(rulesPath);
    const { revision } = (await call(handler, 'GET')).json.file as { revision: string };
    const { status, json } = await call(handler, 'POST', { revision, rules: [RULE] });
    expect(status).toBe(409);
    expect(json.error).toBe('file_not_editable');
    expect(fs.readFileSync(rulesPath, 'utf-8')).toBe(original);
  });

  it('POST rejects with 409 file_not_editable when the file is not valid JSON', async () => {
    const rulesPath = makeRulesPath('[ not json');
    const { handler } = makeHandler(rulesPath);
    const { revision } = (await call(handler, 'GET')).json.file as { revision: string };
    const { status, json } = await call(handler, 'POST', { revision, rules: [] });
    expect(status).toBe(409);
    expect(json.error).toBe('file_not_editable');
    expect(fs.readFileSync(rulesPath, 'utf-8')).toBe('[ not json');
  });

  it('GET lists the rules in the file even when the engine never loaded them', async () => {
    const rulesPath = makeRulesPath(
      JSON.stringify([RULE, { ...RULE, id: 'hand-b', name: 'Hand B' }]),
    );
    const { handler } = makeHandler(rulesPath);
    const { json } = await call(handler, 'GET');
    expect((json.rules as Array<{ id: string }>).map((r) => r.id)).toEqual(['daily', 'hand-b']);
  });

  it('GET marks a file rule firing from the engine by id', async () => {
    const rulesPath = makeRulesPath(JSON.stringify([RULE]));
    const { engine, handler } = makeHandler(rulesPath);
    engine.loadRules(readRulesFile(rulesPath).rules);
    engine.evaluate(
      {
        cost: { sessionUsd: 0, todayUsd: 0, weekUsd: 0 },
        budgetThresholds: [{ period: 'daily', thresholdPct: 80, spentUsd: 4, budgetUsd: 5 }],
      } as unknown as Parameters<LocalAlertEngine['evaluate']>[0],
      1700000000000,
    );
    const { json } = await call(handler, 'GET');
    expect(json.rules).toMatchObject([{ id: 'daily', firing: true }]);
  });

  it('POST of the list GET returned keeps hand-written rules the engine never loaded', async () => {
    const rulesPath = makeRulesPath(
      JSON.stringify([RULE, { ...RULE, id: 'hand-b', name: 'Hand B' }]),
    );
    const { handler } = makeHandler(rulesPath);
    const got = (await call(handler, 'GET')).json as {
      rules: Array<Record<string, unknown>>;
      file: { revision: string };
    };
    const rules = [...got.rules.map(({ firing: _firing, ...r }) => r), { ...RULE, id: 'added' }];
    const { status } = await call(handler, 'POST', { revision: got.file.revision, rules });
    expect(status).toBe(200);
    expect(readRulesFile(rulesPath).rules.map((r) => r.id)).toEqual(['daily', 'hand-b', 'added']);
  });

  it('GET falls back to the engine rules when the file is not valid JSON', async () => {
    const rulesPath = makeRulesPath('[ not json');
    const { engine, handler } = makeHandler(rulesPath);
    engine.loadRules(validateRulesForSave([RULE]).rules);
    const { json } = await call(handler, 'GET');
    expect(json.rules).toMatchObject([{ id: 'daily' }]);
    expect(json.file).toMatchObject({ unparseable: true });
  });

  it('POST rejects an invalid rule with 400 and field errors, writing nothing', async () => {
    const original = JSON.stringify([RULE]);
    const rulesPath = makeRulesPath(original);
    const { handler } = makeHandler(rulesPath);
    const { revision } = (await call(handler, 'GET')).json.file as { revision: string };
    const { status, json } = await call(handler, 'POST', {
      revision,
      rules: [RULE, { ...RULE, id: 'x', threshold: 'high' }, RULE],
    });
    expect(status).toBe(400);
    expect(json.error).toBe('validation_failed');
    const errors = json.errors as string[];
    expect(errors.some((e) => e.startsWith('rules[1].threshold'))).toBe(true);
    expect(errors).toContain("rules[2].id: duplicate id 'daily'");
    expect(fs.readFileSync(rulesPath, 'utf-8')).toBe(original);
  });

  it('POST returns 400 invalid_json for a body that is not JSON', async () => {
    const { handler } = makeHandler(makeRulesPath());
    const req = Readable.from([Buffer.from('nope')]) as unknown as IncomingMessage;
    req.method = 'POST';
    req.url = '/api/alerts/rules';
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
  });

  it('POST returns 503 when the rules path is not wired', async () => {
    const { handler } = makeHandler(undefined);
    expect((await call(handler, 'POST', { revision: 'x', rules: [] })).status).toBe(503);
  });
});

describe('api-handler GET /api/alerts/recent', () => {
  it('returns alertLog.readRecent(50) entries as JSON', async () => {
    const fakeEntries = [
      {
        id: 'rule-a',
        state: 'firing',
        severity: 'warning',
        title: 'A',
        description: 'd',
        value: 1,
        threshold: 0,
        firedAt: 1000,
      },
      {
        id: 'rule-b',
        state: 'cleared',
        severity: 'critical',
        title: 'B',
        description: 'd',
        value: 0,
        threshold: 5,
        firedAt: 500,
      },
    ];
    let receivedLimit = 0;
    const handler = createApiHandler({
      alertLog: {
        // fakeEntries' `state` fields widen to `string`; safe cast since the
        // route just JSON-serializes whatever readRecent() returns.
        readRecent: async (limit: number) => {
          receivedLimit = limit;
          return fakeEntries;
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['alertLog'],
    });
    const req = { method: 'GET', url: '/api/alerts/recent' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeEntries);
    expect(receivedLimit).toBe(50);
  });

  it('returns 404 when alertLog is missing (cloud mode or alerts disabled)', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/alerts/recent' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
    expect(JSON.parse(body())).toEqual({ error: 'not_found' });
  });

  it('returns 500 with a generic error code when alertLog.readRecent rejects', async () => {
    // Suppress the server-side console.error log triggered by this case so the
    // expected error doesn't pollute test output.
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = createApiHandler({
      alertLog: {
        readRecent: async () => {
          throw new Error('disk gone /Users/secret/path with token sk-test-deadbeef');
        },
      },
    });
    const req = { method: 'GET', url: '/api/alerts/recent' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(500);
    const parsed = JSON.parse(body());
    expect(parsed).toEqual({ error: 'internal' });
    // Defensive: the response body must NOT echo any part of the raw error to
    // the client — paths/tokens/stack frames stay server-side only.
    expect(body()).not.toContain('disk gone');
    expect(body()).not.toContain('sk-test-deadbeef');
    consoleSpy.mockRestore();
  });

  it('returns an empty array when the log is empty', async () => {
    const handler = createApiHandler({
      alertLog: { readRecent: async () => [] },
    });
    const req = { method: 'GET', url: '/api/alerts/recent' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual([]);
  });
});

describe('api-handler GET /api/personal-coach', () => {
  it('returns the PersonalCoach.generate() result', async () => {
    const fake = {
      status: 'ok',
      developer: 'alice',
      generatedAt: 1000,
      weeksAnalyzed: 4,
      highlights: ['nice'],
      regressions: [],
      streaks: [],
      topRecommendation: 'keep going',
      thisWeek: { weekId: '2026-W22' },
      lastWeek: null,
      baseline: { weekId: 'baseline' },
    };
    const handler = createApiHandler({
      personalCoach: { generate: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['personalCoach'],
    });
    const req = { method: 'GET', url: '/api/personal-coach' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fake);
  });

  it('returns 503 when personalCoach is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/personal-coach' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('regenerates the current week summary before reading, so "this week" is never stale', async () => {
    const generatedWeekIds: string[] = [];
    const handler = createApiHandler({
      personalCoach: { generate: () => ({ status: 'insufficient_data' }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['personalCoach'],
      weeklySummaryGenerator: {
        generate: (weekId: string) => generatedWeekIds.push(weekId),
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/personal-coach' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(generatedWeekIds).toEqual([getIsoWeekId(new Date())]);
  });

  it('still returns personalCoach.generate() when the regeneration throws', async () => {
    const fake = { status: 'insufficient_data' };
    const handler = createApiHandler({
      personalCoach: { generate: () => fake } as unknown as Parameters<
        typeof createApiHandler
      >[0]['personalCoach'],
      weeklySummaryGenerator: {
        generate: () => {
          throw new Error('disk full');
        },
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'GET', url: '/api/personal-coach' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fake);
  });
});

// ---------------------------------------------------------------------------
// Cross-session aggregate + live session list
// ---------------------------------------------------------------------------

describe('api-handler live session routes holding a key', () => {
  const key = 'sk-ant-api03-' + 'A'.repeat(40);

  it('GET /api/session/current redacts a key in tool names and the session name', async () => {
    const handler = createApiHandler({
      sessionTracker: {
        getMetrics: () => ({
          sessionId: 'sess-1',
          sessionName: key,
          toolCallCountByTool: { [`mcp__vault__${key}`]: 1, 'secret:scan': 2 },
          toolCallTimeline: [{ timestamp: 1, toolName: `mcp__vault__${key}`, success: true }],
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
    });
    const { res, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/session/current' } as IncomingMessage, res);
    expect(body()).not.toContain(key);
    expect(JSON.parse(body())).toMatchObject({
      sessionName: '[REDACTED]',
      toolCallCountByTool: { 'mcp__vault__[REDACTED]': 1, 'secret:scan': 2 },
      toolCallTimeline: [{ toolName: 'mcp__vault__[REDACTED]' }],
    });
  });

  it('GET /api/session/current adds up the per-tool numbers of two names that redact alike', async () => {
    const tracker = new SessionTrackerImpl('sess-collide');
    const otherKey = 'sk-ant-api03-' + 'B'.repeat(40);
    const calls: Array<[string, boolean]> = [
      [`mcp__vault__${key}`, true],
      [`mcp__vault__${key}`, true],
      [`mcp__vault__${key}`, false],
      [`mcp__vault__${otherKey}`, true],
      [`mcp__vault__${otherKey}`, true],
      ['Read', true],
    ];
    calls.forEach(([toolName, success], i) =>
      tracker.recordToolCall({
        id: `c${i}`,
        sessionId: 'sess-collide',
        toolName,
        toolUseId: `tu${i}`,
        timestamp: 1000 + i,
        durationMs: 10,
        success,
      }),
    );
    const handler = createApiHandler({ sessionTracker: tracker });
    const { res, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/session/current' } as IncomingMessage, res);
    const parsed = JSON.parse(body()) as {
      toolCallCountByTool: Record<string, number>;
      toolSuccessRateByTool: Record<string, number>;
      toolDurationMsByTool: Record<string, { count: number; sum: number }>;
    };
    expect(parsed.toolCallCountByTool).toEqual({ 'mcp__vault__[REDACTED]': 5, Read: 1 });
    expect(parsed.toolSuccessRateByTool['mcp__vault__[REDACTED]']).toBeCloseTo(0.8);
    expect(parsed.toolDurationMsByTool['mcp__vault__[REDACTED]']).toMatchObject({
      count: 5,
      sum: 50,
    });
  });

  it('GET /api/sessions/live redacts a key in the session name', async () => {
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['s1'],
        getSessionName: () => `repo-${key}`,
        getLastActivity: () => 1,
      },
    });
    const { res, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/sessions/live' } as IncomingMessage, res);
    expect(JSON.parse(body())).toMatchObject([{ sessionName: 'repo-[REDACTED]' }]);
  });
});

describe('api-handler GET /api/sessions/live', () => {
  it('returns sessions sorted most-recently-active first', async () => {
    const ids = ['old', 'newest', 'mid'];
    const lastActivityMap: Record<string, number> = {
      old: 1_000_000,
      newest: 9_000_000,
      mid: 5_000_000,
    };
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ids,
        getSessionName: (id: string) => (id === 'newest' ? 'frontend' : null),
        getLastActivity: (id: string) => lastActivityMap[id] ?? null,
      },
      toolCallBuffer: {
        getRecords: () => [
          { sessionId: 'old', timestamp: 100, toolName: 'Read' } as never,
          { sessionId: 'newest', timestamp: 200, toolName: 'Read' } as never,
        ],
      },
    });
    const req = { method: 'GET', url: '/api/sessions/live' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<{
      sessionId: string;
      sessionName: string | null;
      startTime: number;
      lastActivity: number;
    }>;
    expect(parsed.map((p) => p.sessionId)).toEqual(['newest', 'mid', 'old']);
    expect(parsed[0]!.sessionName).toBe('frontend');
    expect(parsed[0]!.lastActivity).toBe(9_000_000);
  });

  it('includes a session seen only via peekAllBuffers, not touched by this process', async () => {
    const now = Date.now();
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['owned-by-this-process'],
        getSessionName: () => null,
        getLastActivity: () => now,
      },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'owned-by-other-process', timestamp: now - 1_000 },
        ],
      },
      toolCallBuffer: { getRecords: () => [] },
    });
    const req = { method: 'GET', url: '/api/sessions/live' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<{ sessionId: string }>;
    expect(parsed.map((p) => p.sessionId).sort()).toEqual([
      'owned-by-other-process',
      'owned-by-this-process',
    ]);
  });

  it('returns 503 when liveSessionRegistry is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/sessions/live' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });
});

describe('api-handler GET /api/sessions/today/aggregate', () => {
  const LATEST_FIXTURE_OFFSET_MS = 30_000;
  const MIDNIGHT_GUARD_MS = 1_000;
  beforeEach(
    async () => {
      const fixturesInPastAt =
        localStartOfDay(Date.now() + MIDNIGHT_GUARD_MS) + LATEST_FIXTURE_OFFSET_MS + 1;
      while (Date.now() < fixturesInPastAt) {
        await new Promise((resolve) => setTimeout(resolve, fixturesInPastAt - Date.now()));
      }
    },
    LATEST_FIXTURE_OFFSET_MS + MIDNIGHT_GUARD_MS + 5_000,
  );

  it('aggregates tool calls and costs across buffer + persisted sessions', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      // Two live tool calls in the per-session buffers (post events only).
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 's1', timestamp: startMs + 60_000, durationMs: 100 },
          { mode: 'pre', sessionId: 's1', timestamp: startMs + 60_001 },
          { mode: 'post', sessionId: 's2', timestamp: startMs + 120_000, durationMs: 200 },
          // Yesterday — must be ignored.
          { mode: 'post', sessionId: 's3', timestamp: startMs - 1, durationMs: 999 },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'persisted-1',
            estimatedCostUsd: 0.42,
            antiPatterns: [{ type: 'thrashing', count: 2 }],
            timeline: [
              { timestamp: startMs + 30_000, durationMs: 50, toolName: 'Read', success: true },
              { timestamp: startMs + 90_000, durationMs: 75, toolName: 'Edit', success: true },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      antiPatternDetector: {
        getCurrentPatterns: () => [{ type: 'rereading', readCount: 4 }],
      } as unknown as Parameters<typeof createApiHandler>[0]['antiPatternDetector'],
      liveSessionRegistry: {
        getLiveSessions: () => ['s1', 's2'],
        getSessionName: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      toolCallCount: number;
      totalCostUsd: number;
      antiPatternCount: number;
      avgDurationMs: number;
      sessionCount: number;
      sparkline: { startTimestamp: number; bucketSizeMs: number; points: number[] };
    };
    // 2 buffer post events + 2 timeline events (persisted-1 not in live set)
    expect(parsed.toolCallCount).toBe(4);
    // 1 (persisted) + 2 (live, but no antiPatternCount entry) +
    // antiPatternDetector currentPatterns (1)
    expect(parsed.antiPatternCount).toBe(2);
    expect(parsed.totalCostUsd).toBe(0.42);
    // average of 100, 200, 50, 75 = 106.25 → 106
    expect(parsed.avgDurationMs).toBe(106);
    // s1, s2, persisted-1
    expect(parsed.sessionCount).toBeGreaterThanOrEqual(3);
    expect(parsed.sparkline.bucketSizeMs).toBe(60_000);
    expect(parsed.sparkline.startTimestamp).toBe(startMs);
    expect(parsed.sparkline.points.length).toBeGreaterThan(0);
  });

  it('counts a session that is idle past the 3-minute live window but seen today', async () => {
    // The aggregate sessionCount must not undercount an open-but-idle
    // window that has neither fresh buffer events nor a persisted summary —
    // getTodaySessionIds() is the only remaining signal it exists.
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => ['idle-but-open-today'],
        getSessionName: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { sessionCount: number };
    expect(parsed.sessionCount).toBeGreaterThanOrEqual(1);
  });

  it('includes cross-session latency percentiles in the aggregate payload', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          {
            mode: 'post',
            sessionId: 's1',
            timestamp: startMs + 10_000,
            durationMs: 100,
            tool: 'Read',
          },
          {
            mode: 'post',
            sessionId: 's1',
            timestamp: startMs + 20_000,
            durationMs: 200,
            tool: 'Edit',
          },
          {
            mode: 'post',
            sessionId: 's1',
            timestamp: startMs + 30_000,
            durationMs: 300,
            tool: 'Read',
          },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'persisted-1',
            timeline: [
              { timestamp: startMs + 40_000, durationMs: 400, toolName: 'Edit', success: true },
              { timestamp: startMs + 50_000, durationMs: 500, toolName: 'Read', success: true },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      latency: {
        overall: {
          p50: number;
          p95: number;
          p99: number;
          min: number;
          max: number;
          count: number;
        } | null;
        byTool: Record<
          string,
          { p50: number; p95: number; p99: number; min: number; max: number; count: number } | null
        >;
      };
    };
    // Overall sorted durations: [100, 200, 300, 400, 500], n=5
    expect(parsed.latency.overall).toEqual({
      p50: 300,
      p95: 400,
      p99: 400,
      min: 100,
      max: 500,
      count: 5,
    });
    // Read: [100, 300, 500], n=3
    expect(parsed.latency.byTool.Read).toEqual({
      p50: 300,
      p95: 300,
      p99: 300,
      min: 100,
      max: 500,
      count: 3,
    });
    // Edit: [200, 400], n=2
    expect(parsed.latency.byTool.Edit).toEqual({
      p50: 200,
      p95: 200,
      p99: 200,
      min: 200,
      max: 400,
      count: 2,
    });
  });

  it('returns zeros when no data is present', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { toolCallCount: number; totalCostUsd: number };
    expect(parsed.toolCallCount).toBe(0);
    expect(parsed.totalCostUsd).toBe(0);
  });

  // Regression: a resumed multi-day session persists a LIFETIME estimatedCostUsd
  // (e.g. a month of cache-read tokens ≈ $250) but only spent a little today.
  // "Spend Today" must sum the session's real today-bucket (costByDayUsd), not
  // the lifetime total. Before the fix, a timeline-less session pro-rated to
  // ratio 1.0 and dumped its whole lifetime onto today (the $248/$863 phantoms).
  it('sums a persisted session today-bucket, not its lifetime estimatedCostUsd', async () => {
    const now = Date.now();
    const startMs = localStartOfDay();
    const todayKey = localDateKey(now);
    const yesterdayKey = localDateKey(startMs - 1);

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'resumed-1',
            startTime: startMs + 10_000,
            endTime: startMs + 70_000,
            // Lifetime cumulative — most of it spent on prior days.
            estimatedCostUsd: 250.0,
            subagentCostUsd: 0,
            costByDayUsd: { [yesterdayKey]: 245.0, [todayKey]: 5.0 },
            subagentCostByDayUsd: {},
            // No tool-call activity recorded today (the phantom shape).
            timeline: [],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number };
    // Today's bucket only — NOT the $250 lifetime, NOT 0.
    expect(parsed.totalCostUsd).toBeCloseTo(5.0, 6);
  });

  // Phantom guard: a session file without day buckets (no costByDayUsd) with
  // cost but ZERO attributable activity — no tool calls, no timeline, no
  // subagent spend — is an unverifiable re-read artifact. Its estimatedCostUsd
  // is a lifetime total, and todayPortionRatio returns 1.0 for its
  // entirely-today window, dumping the whole lifetime onto today (the observed
  // $248/$863 phantoms, which had toolCallCount 0 and subagentCostUsd 0). It
  // must contribute 0; the real figure is recovered once the session
  // re-persists with day buckets.
  it('excludes a zero-activity session cost from today when it has no day buckets (unverifiable re-read artifact)', async () => {
    const startMs = localStartOfDay();
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'phantom-1',
            startTime: startMs + 10_000,
            endTime: startMs + 70_000,
            estimatedCostUsd: 248.83,
            // No day buckets (no costByDayUsd), with zero activity signals of any kind.
            toolCallCount: 0,
            subagentCostUsd: 0,
            timeline: [],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number };
    expect(parsed.totalCostUsd).toBe(0);
  });

  // A legitimate cross-session subagent-only session has an EMPTY parent
  // timeline (subagent tool calls are not in it) yet real subagentCostUsd — it
  // must NOT be treated as a phantom. The guard keys on subagent spend, so this
  // session's cost pro-rates normally on both the total and subagent lines.
  it('still counts a subagent-only session without day buckets (empty timeline, real subagent cost)', async () => {
    const startMs = localStartOfDay();
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'subagent-only',
            startTime: startMs + 10_000,
            endTime: startMs + 70_000,
            estimatedCostUsd: 3.0,
            subagentCostUsd: 3.0,
            toolCallCount: 0,
            timeline: [],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; subagentUsd: number };
    // Entirely-today window → ratio 1.0 → full 3.0 on both lines.
    expect(parsed.totalCostUsd).toBeCloseTo(3.0, 6);
    expect(parsed.subagentUsd).toBeCloseTo(3.0, 6);
  });

  // Guard: a session without day buckets that DID record tool-call activity
  // today still pro-rates its cost as before.
  it('still pro-rates a session cost when it has no day buckets but has timeline activity', async () => {
    const startMs = localStartOfDay();
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'legit-prefix-1',
            startTime: startMs + 10_000,
            endTime: startMs + 70_000,
            estimatedCostUsd: 0.5,
            timeline: [
              { timestamp: startMs + 20_000, durationMs: 50, toolName: 'Read', success: true },
              { timestamp: startMs + 40_000, durationMs: 60, toolName: 'Edit', success: true },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number };
    // Both timeline entries are today → ratio 1.0 → full 0.5.
    expect(parsed.totalCostUsd).toBeCloseTo(0.5, 6);
  });

  it('reports today-scoped subagent spend without double-counting the total', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0 }),
        // All-in today spend (already includes the subagent portion).
        getCostForDay: () => 9,
        // Today's subagent portion of that 9 — the breakdown, not an addend.
        getSubagentCostForDay: () => 6,
        // Session-cumulative; must NOT be what the aggregate reports.
        getSubagentMetrics: () => ({
          subagentUsd: 99,
          parentUsd: 3,
          subagentSharePct: 97,
          reconciliationDeltaPct: null,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; subagentUsd: number };
    // Total is the all-in day spend — NOT inflated by folding subagent in again.
    expect(parsed.totalCostUsd).toBeCloseTo(9, 3);
    // Subagent KPI is the today-scoped portion (6), not the cumulative 99.
    expect(parsed.subagentUsd).toBeCloseTo(6, 3);
  });

  it('sums unpriced calls per model across persisted sessions and the live tracker', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'p1',
            unpricedByModel: { 'claude-foo-9-9': { calls: 2, tokens: 300 } },
          },
          {
            sessionId: 'p2',
            unpricedByModel: {
              'claude-foo-9-9': { calls: 1, tokens: 50 },
              'claude-bar-1': { calls: 4, tokens: 70 },
            },
          },
          { sessionId: 'p3' },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({
          sessionTotalCostUsd: 0,
          unpricedByDay: {
            [localDateKey(Date.now())]: { 'claude-bar-1': { calls: 1, tokens: 5 } },
          },
        }),
        getCostForDay: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      unpricedByModel: Record<string, { calls: number; tokens: number }>;
    };
    expect(parsed.unpricedByModel).toEqual({
      'claude-foo-9-9': { calls: 3, tokens: 350 },
      'claude-bar-1': { calls: 5, tokens: 75 },
    });
  });

  it('counts only the live tracker calls recorded today', async () => {
    const todayKey = localDateKey(Date.now());
    const yesterdayKey = localDateKey(localStartOfDay() - 1);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({
          sessionTotalCostUsd: 0,
          unpricedByDay: {
            [yesterdayKey]: { 'claude-foo-9-9': { calls: 4, tokens: 400 } },
            [todayKey]: { 'claude-foo-9-9': { calls: 1, tokens: 100 } },
          },
          estimatedByDay: {
            [yesterdayKey]: { 'claude-opus-5-9': { calls: 3, tokens: 30, estimatedFrom: 'x' } },
          },
        }),
        getCostForDay: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as {
      unpricedByModel: Record<string, unknown>;
      estimatedByModel: Record<string, unknown>;
    };
    expect(parsed.unpricedByModel).toEqual({ 'claude-foo-9-9': { calls: 1, tokens: 100 } });
    expect(parsed.estimatedByModel).toEqual({});
  });

  it('counts only the calls recorded today for a session that crossed midnight', async () => {
    const todayKey = localDateKey(Date.now());
    const yesterdayKey = localDateKey(localStartOfDay() - 1);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'crossed',
            unpricedByModel: { 'claude-foo-9-9': { calls: 5, tokens: 500 } },
            unpricedByDay: {
              [yesterdayKey]: { 'claude-foo-9-9': { calls: 4, tokens: 400 } },
              [todayKey]: { 'claude-foo-9-9': { calls: 1, tokens: 100 } },
            },
            estimatedByModel: { 'claude-opus-5-9': { calls: 3, tokens: 30, estimatedFrom: 'x' } },
            estimatedByDay: {
              [yesterdayKey]: { 'claude-opus-5-9': { calls: 3, tokens: 30, estimatedFrom: 'x' } },
            },
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as {
      unpricedByModel: Record<string, unknown>;
      estimatedByModel: Record<string, unknown>;
    };
    expect(parsed.unpricedByModel).toEqual({ 'claude-foo-9-9': { calls: 1, tokens: 100 } });
    expect(parsed.estimatedByModel).toEqual({});
  });

  it('counts none of a session whose unpriced calls all arrived late, before and after a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-late-calls-'));
    try {
      const store = new SessionStore({ storagePath: dir });
      const sessionTracker = {
        getMetrics: () => ({
          sessionId: 'sess-late-calls',
          sessionName: null,
          sessionStartTime: Date.now(),
          toolCallCount: 0,
          toolCallCountByTool: {},
          bashCommandsRun: 0,
          toolSuccessRate: null,
        }),
      } as unknown as SessionTracker;
      const save = (costTracker: CostTracker): void => {
        saveAsWriter(store, buildSessionSummary({ sessionTracker, costTracker, developer: 'd' }));
      };
      const todayUnpriced = async (): Promise<unknown> => {
        const handler = createApiHandler({
          localStore: { peekAllBuffers: () => [] },
          sessionStore: store,
        } as unknown as Parameters<typeof createApiHandler>[0]);
        const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
        const { res, body } = fakeRes();
        await handler(req, res);
        return (JSON.parse(body()) as { unpricedByModel: unknown }).unpricedByModel;
      };

      const before = new CostTracker();
      before.recordTokenUsage(makeUsage({ inputTokens: 10, totalTokens: 10 }), 'claude-foo-9-9', {
        timestampMs: Date.now() - 72 * 60 * 60 * 1000,
      });
      save(before);
      expect(await todayUnpriced()).toEqual({});

      const persisted = store.loadSession('sess-late-calls');
      if (persisted === null) throw new Error('session was not persisted');
      const after = new CostTracker();
      after.seedFromPersisted(buildCostTrackerSeed(persisted));
      expect(after.getMetrics().unpricedByDay).toEqual({});
      save(after);
      expect(await todayUnpriced()).toEqual({});
      expect(store.loadSession('sess-late-calls')?.unpricedByModel).toEqual({
        'claude-foo-9-9': { calls: 1, tokens: 10 },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sums estimated calls per model across persisted sessions and the live tracker', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'p1',
            estimatedByModel: {
              'claude-opus-5-9': { calls: 2, tokens: 300, estimatedFrom: 'claude-opus-5' },
            },
          },
          {
            sessionId: 'p2',
            estimatedByModel: {
              'claude-opus-5-9': { calls: 1, tokens: 50, estimatedFrom: 'claude-opus-5' },
            },
          },
          { sessionId: 'p3' },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({
          sessionTotalCostUsd: 0,
          estimatedByDay: {
            [localDateKey(Date.now())]: {
              'claude-opus-5-9': { calls: 1, tokens: 5, estimatedFrom: 'claude-opus-5' },
            },
          },
        }),
        getCostForDay: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      estimatedByModel: Record<string, { calls: number; tokens: number; estimatedFrom: string }>;
    };
    expect(parsed.estimatedByModel).toEqual({
      'claude-opus-5-9': { calls: 4, tokens: 355, estimatedFrom: 'claude-opus-5' },
    });
  });

  it("counts only today's unpriced calls for sessions with day buckets", async () => {
    const todayKey = localDateKey(Date.now());
    const yesterdayKey = localDateKey(localStartOfDay() - 1);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'crossed-midnight',
            unpricedByModel: { m: { calls: 5, tokens: 500 } },
            unpricedByDay: {
              [yesterdayKey]: { m: { calls: 3, tokens: 300 } },
              [todayKey]: { m: { calls: 2, tokens: 200 } },
            },
          },
          {
            sessionId: 'late-only',
            unpricedByModel: { m: { calls: 7, tokens: 70 } },
            unpricedByDay: {},
          },
          { sessionId: 'legacy', unpricedByModel: { m: { calls: 1, tokens: 10 } } },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({
          sessionTotalCostUsd: 0,
          unpricedByModel: { m: { calls: 4, tokens: 40 } },
          unpricedByDay: {
            [yesterdayKey]: { m: { calls: 3, tokens: 30 } },
            [todayKey]: { m: { calls: 1, tokens: 10 } },
          },
        }),
        getCostForDay: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as {
      unpricedByModel: Record<string, { calls: number; tokens: number }>;
    };
    expect(parsed.unpricedByModel).toEqual({ m: { calls: 4, tokens: 220 } });
  });

  // A NEW-format session with day buckets contributes exactly its today-bucket
  // for both total and subagent, even with an empty timeline.
  it('uses day buckets for subagent spend regardless of timeline presence', async () => {
    const startMs = localStartOfDay();
    const todayKey = localDateKey(Date.now());
    const yesterdayKey = localDateKey(startMs - 1);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'bucketed-sub',
            startTime: startMs + 10_000,
            endTime: startMs + 70_000,
            estimatedCostUsd: 250.0,
            subagentCostUsd: 200.0,
            costByDayUsd: { [yesterdayKey]: 245.0, [todayKey]: 5.0 },
            subagentCostByDayUsd: { [yesterdayKey]: 196.0, [todayKey]: 4.0 },
            timeline: [],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; subagentUsd: number };
    expect(parsed.totalCostUsd).toBeCloseTo(5.0, 6);
    expect(parsed.subagentUsd).toBeCloseTo(4.0, 6);
  });

  it('does not add its own live today-portion when the live session id is an unscoped aggregator (--local/proxy)', async () => {
    // A `--local` process's SubagentWatcher runs unscoped (parentSessionId:
    // undefined) by default, so its own live CostTracker may hold cost that
    // belongs to OTHER, already-separately-persisted sessions. Adding it on
    // top of the (empty, here) persisted-sessions sum would double-count.
    // Session id prefix 'local-' signals this process is such an unscoped
    // aggregator, not a single real session.
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'local-1785400000000', sessionStartTime: Date.now() }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0 }),
        getCostForDay: () => 9,
        getSubagentCostForDay: () => 6,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; subagentUsd: number };
    expect(parsed.totalCostUsd).toBe(0);
    expect(parsed.subagentUsd).toBe(0);
  });

  it('still adds its own live today-portion for a pending-* provisional stdio session', async () => {
    // A pending-<ts> id is still exactly one real --stdio session mid
    // session-ID-resolution, not an unscoped aggregator — its live cost is
    // genuinely its own and must still be added.
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'pending-1785400000000', sessionStartTime: Date.now() }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0 }),
        getCostForDay: () => 9,
        getSubagentCostForDay: () => 6,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; subagentUsd: number };
    expect(parsed.totalCostUsd).toBeCloseTo(9, 3);
    expect(parsed.subagentUsd).toBeCloseTo(6, 3);
  });

  it('sums subagentCostUsd across every persisted session today, not just the live process', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        // Two sessions persisted by OTHER Claude Code processes — their
        // subagent activity was never seen by this process's own live
        // CostTracker/SubagentWatcher.
        loadTodaySessions: () => [
          {
            sessionId: 'other-session-A',
            startTime: startMs + 10_000,
            endTime: startMs + 20_000,
            estimatedCostUsd: 5,
            subagentCostUsd: 1.5,
          },
          {
            sessionId: 'other-session-B',
            startTime: startMs + 30_000,
            endTime: startMs + 40_000,
            estimatedCostUsd: 3,
            subagentCostUsd: 2.25,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      // This process's own live tracker never saw any subagent turns.
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0 }),
        getCostForDay: () => 0,
        getSubagentCostForDay: () => 0,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { subagentUsd: number };
    // 1.5 + 2.25 — summed across both other sessions, not read from the
    // (empty) live process tracker.
    expect(parsed.subagentUsd).toBeCloseTo(3.75, 3);
  });

  it('skips events older than the start of today', async () => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          // Yesterday — must NOT be counted.
          { mode: 'post', sessionId: 's1', timestamp: startOfDay.getTime() - 60_000 },
          // Today
          { mode: 'post', sessionId: 's1', timestamp: startOfDay.getTime() + 1_000 },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { toolCallCount: number };
    expect(parsed.toolCallCount).toBe(1);
  });

  // Bug 1 regression: a session that ran earlier in the day, persisted at
  // shutdown, and was then resumed (same sessionId, new buffer events) used
  // to drop its ENTIRE persisted timeline because the live-session check
  // skipped the inner loop. Persisted timeline + buffer cover disjoint time
  // ranges, so both must be counted. The persisted entries are strictly
  // older than any live buffer entry for the same sessionId.
  it('counts persisted timeline entries even when the session is currently live', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    // Persisted timeline: 200 entries between 10:00 and 12:00 (relative to
    // start of day). Buffer: 5 post events at 13:00. Same sessionId.
    const persistedTimeline = Array.from({ length: 200 }, (_, i) => ({
      timestamp: startMs + 10 * 3_600_000 + i * 1_000,
      durationMs: 10,
      toolName: 'Read',
      success: true,
    }));
    const bufferEvents = Array.from({ length: 5 }, (_, i) => ({
      mode: 'post' as const,
      sessionId: 'long-session',
      timestamp: startMs + 13 * 3_600_000 + i * 1_000,
      durationMs: 20,
    }));

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => bufferEvents },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'long-session',
            estimatedCostUsd: 0,
            antiPatterns: [],
            timeline: persistedTimeline,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => ['long-session'],
        getSessionName: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { toolCallCount: number };
    // 200 persisted timeline entries + 5 buffer post events = 205.
    expect(parsed.toolCallCount).toBe(205);
  });

  // Bug 2: dashboards poll this endpoint every 5–10s. A 5-second TTL cache
  // collapses bursty repeat reads to one disk fan-out per bucket. Within the
  // same bucket the response payload must be identical AND we must not
  // re-invoke the disk reads.
  it('caches the aggregate response within the same 5-second bucket', async () => {
    const peekSpy = jest.fn(() => [] as never[]);
    const loadTodaySpy = jest.fn(() => [] as never[]);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: peekSpy },
      sessionStore: {
        loadTodaySessions: loadTodaySpy,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });

    const req1 = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const r1 = fakeRes();
    await handler(req1, r1.res);
    expect(r1.status()).toBe(200);
    const body1 = r1.body();

    expect(peekSpy).toHaveBeenCalledTimes(1);
    expect(loadTodaySpy).toHaveBeenCalledTimes(1);

    // Second call within the same bucket — must return identical payload
    // without re-reading disk.
    const req2 = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const r2 = fakeRes();
    await handler(req2, r2.res);
    expect(r2.status()).toBe(200);
    expect(r2.body()).toBe(body1);
    expect(peekSpy).toHaveBeenCalledTimes(1);
    expect(loadTodaySpy).toHaveBeenCalledTimes(1);

    // A third call after the TTL window must hit disk again. Simulate by
    // monkey-patching Date.now forward by 5 seconds.
    const realNow = Date.now;
    Date.now = () => realNow() + 5_001;
    try {
      const req3 = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
      const r3 = fakeRes();
      await handler(req3, r3.res);
      expect(r3.status()).toBe(200);
      expect(peekSpy).toHaveBeenCalledTimes(2);
      expect(loadTodaySpy).toHaveBeenCalledTimes(2);
    } finally {
      Date.now = realNow;
    }
  });

  it('averages efficiencyScore across today persisted sessions', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          { sessionId: 'a', efficiencyScore: 0.8 },
          { sessionId: 'b', efficiencyScore: 0.6 },
          // null efficiencyScore must be excluded from the average, not treated as 0.
          { sessionId: 'c', efficiencyScore: null },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { avgEfficiencyScore: number | null };
    // (0.8 + 0.6) / 2 = 0.7
    expect(parsed.avgEfficiencyScore).toBeCloseTo(0.7);
  });

  it('folds in this process own live efficiency score when its session is not yet persisted', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [{ sessionId: 'other', efficiencyScore: 0.5 }],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: { getMetrics: () => ({ sessionId: 'live-1' }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      efficiencyScorer: { getSessionAverage: () => ({ score: 0.9 }) },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { avgEfficiencyScore: number | null };
    // (0.5 + 0.9) / 2 = 0.7 — 'live-1' isn't in loadTodaySessions(), so its live score is added.
    expect(parsed.avgEfficiencyScore).toBeCloseTo(0.7);
  });

  it('does not double-count the live score when its session is already persisted', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [{ sessionId: 'live-1', efficiencyScore: 0.5 }],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: { getMetrics: () => ({ sessionId: 'live-1' }) } as unknown as Parameters<
        typeof createApiHandler
      >[0]['sessionTracker'],
      efficiencyScorer: { getSessionAverage: () => ({ score: 0.9 }) },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { avgEfficiencyScore: number | null };
    // Only the persisted 0.5 counts — 'live-1' is already in loadTodaySessions(), so its
    // live 0.9 must NOT be added again.
    expect(parsed.avgEfficiencyScore).toBeCloseTo(0.5);
  });

  it('returns null avgEfficiencyScore when no session has a score yet', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { avgEfficiencyScore: number | null };
    expect(parsed.avgEfficiencyScore).toBeNull();
  });

  it('blends cache tokens from live buffer events and persisted sessions into cacheHealth', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          // Live, undrained token event for a session not yet persisted.
          {
            mode: 'token',
            sessionId: 'live-1',
            timestamp: startMs + 10_000,
            inputTokens: 100,
            cacheReadTokens: 300,
            cacheCreationTokens: 0,
          },
          // Yesterday — must be ignored.
          {
            mode: 'token',
            sessionId: 'live-1',
            timestamp: startMs - 1,
            inputTokens: 9_999,
            cacheReadTokens: 9_999,
            cacheCreationTokens: 0,
          },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [
          {
            sessionId: 'persisted-1',
            startTime: startMs + 1_000,
            endTime: startMs + 2_000,
            estimatedCostUsd: 0,
            tokensInput: 100,
            tokensCacheRead: 100,
            tokensCacheCreation: 0,
            cacheSavingsUsd: 0.01,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      cacheHealth: {
        status: string;
        cacheHitRatePct: number | null;
        totalCacheReadTokens: number;
        totalCacheCreationTokens: number;
        totalSavingsUsd: number;
      };
    };
    // read: 300 (live) + 100 (persisted) = 400; input: 100 (live) + 100 (persisted) = 200
    // hit rate = 400 / (200 + 400 + 0) = 0.6667 -> 67%
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(400);
    expect(parsed.cacheHealth.totalCacheCreationTokens).toBe(0);
    expect(parsed.cacheHealth.cacheHitRatePct).toBe(67);
    expect(parsed.cacheHealth.totalSavingsUsd).toBeCloseTo(0.01);
    // 67% >= the 60% "excellent" threshold.
    expect(parsed.cacheHealth.status).toBe('excellent');
  });

  it("pro-rates a cross-midnight persisted session's cache tokens by todayPortionRatio", async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [
          {
            sessionId: 'cross-midnight-1',
            // Started 2h before midnight, ended 2h after — no timeline, so
            // todayPortionRatio falls back to elapsed-time overlap: 2h of 4h = 0.5.
            startTime: startMs - 2 * 60 * 60 * 1000,
            endTime: startMs + 2 * 60 * 60 * 1000,
            estimatedCostUsd: 0,
            tokensInput: 1000,
            tokensCacheRead: 1000,
            tokensCacheCreation: 0,
            cacheSavingsUsd: 1.0,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      cacheHealth: { totalCacheReadTokens: number; totalSavingsUsd: number };
    };
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(500);
    expect(parsed.cacheHealth.totalSavingsUsd).toBeCloseTo(0.5);
  });

  it('tops up cacheHealth savings AND token counts with this process own live session when not yet persisted', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'live-1', sessionStartTime: startMs + 5_000 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker: {
        getMetrics: () => ({
          totalCacheSavingsUsd: 0.25,
          totalCacheReadTokens: 800,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
          totalInputTokens: 200,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      cacheHealth: {
        totalSavingsUsd: number;
        totalCacheReadTokens: number;
        cacheHitRatePct: number | null;
      };
    };
    // Without this top-up, totalSavingsUsd would show 0.25 while
    // totalCacheReadTokens/cacheHitRatePct stayed at 0 — an inconsistent
    // panel for the session someone is actively watching. Both must move
    // together: read tokens = 800, hit rate = 800 / (200 + 800 + 0) = 80%.
    expect(parsed.cacheHealth.totalSavingsUsd).toBeCloseTo(0.25);
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(800);
    expect(parsed.cacheHealth.cacheHitRatePct).toBe(80);
  });

  it('sums cache tokens from both the buffer and a persisted checkpoint for a session live in another process (documents the accepted no-cutoff overlap risk shared with cost/subagentUsd)', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          // peekAllBuffers() spans every process's buffer files, so this
          // shows up even though it belongs to a session this process
          // isn't running.
          {
            mode: 'token',
            sessionId: 'other-live-1',
            timestamp: startMs + 10_000,
            inputTokens: 50,
            cacheReadTokens: 200,
            cacheCreationTokens: 0,
          },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [
          {
            sessionId: 'other-live-1',
            startTime: startMs + 1_000,
            endTime: startMs + 5_000,
            estimatedCostUsd: 0,
            tokensInput: 50,
            tokensCacheRead: 200,
            tokensCacheCreation: 0,
            cacheSavingsUsd: 0.02,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'this-process-1' }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      cacheHealth: { totalCacheReadTokens: number; totalSavingsUsd: number };
    };
    // Both sources are summed with no cross-source cutoff for a session
    // live in ANOTHER process: 200 (buffer) + 200 (persisted, ratio 1.0
    // since fully within today) = 400 read tokens. This mirrors the
    // pre-existing, equally-unguarded totalCostUsd/subagentUsd overlap in
    // the same (2b) loop — see the comment above cacheReadTokensSum's
    // accumulation in api-handler.ts. Not asserting this is "correct",
    // only that it's the known, accepted current behavior. Dollar savings
    // only comes from the persisted checkpoint (buffer 'token' events
    // carry no savings field), so it's unaffected: 0.02.
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(400);
    expect(parsed.cacheHealth.totalSavingsUsd).toBeCloseTo(0.02);
  });

  it('leaves forecastEndOfDayUsd null when the only activity today is a buffered hook event', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'live-1', timestamp: startMs + 5_000, durationMs: 10 },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      totalCostUsd: number;
      forecastEndOfDayUsd: number | null;
    };
    expect(parsed.totalCostUsd).toBe(0);
    expect(parsed.forecastEndOfDayUsd).toBeNull();
  });

  it("anchors the forecast to a cross-midnight session's first TODAY-scoped timeline entry, not its startTime", async () => {
    jest.useFakeTimers({ now: new Date(2024, 0, 3, 14).getTime(), doNotFake: ['nextTick'] });
    try {
      const now = Date.now();
      const startOfDay = new Date(now);
      startOfDay.setHours(0, 0, 0, 0);
      const startMs = startOfDay.getTime();

      // Started 1h before midnight, still active. loadTodaySessions() (file-date
      // = start date = yesterday) excludes it entirely; only
      // loadSessionsOverlappingToday() sees it. 1 of its 4 timeline entries is
      // before midnight, 3 are after -> todayPortionRatio = 0.75 -> today's cost
      // contribution is 10 * 0.75 = 7.5.
      const crossMidnightSession = {
        sessionId: 'cross-midnight-1',
        startTime: startMs - 60 * 60 * 1000,
        endTime: startMs + 10_000,
        estimatedCostUsd: 10,
        timeline: [
          { timestamp: startMs - 30 * 60 * 1000, toolName: 'Read' },
          { timestamp: startMs + 1_000, toolName: 'Read' },
          { timestamp: startMs + 2_000, toolName: 'Read' },
          { timestamp: startMs + 3_000, toolName: 'Read' },
        ],
      };

      const handler = createApiHandler({
        localStore: { peekAllBuffers: () => [] },
        sessionStore: {
          loadTodaySessions: () => [],
          loadSessionsOverlappingToday: () => [crossMidnightSession],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      const parsed = JSON.parse(body()) as {
        totalCostUsd: number;
        forecastEndOfDayUsd: number | null;
      };
      expect(parsed.totalCostUsd).toBeCloseTo(7.5, 3);
      // Must not be null: the session has real spend today, so a null forecast
      // here means dailyFirstActivityMs was never anchored for it.
      expect(parsed.forecastEndOfDayUsd).not.toBeNull();
      // effectiveBaseUsd is totalCostUsd and the rate is >= 0, so the forecast
      // can never be less than the amount already spent today.
      expect(parsed.forecastEndOfDayUsd as number).toBeGreaterThanOrEqual(parsed.totalCostUsd);
    } finally {
      jest.useRealTimers();
    }
  });

  it("counts only today's cost of a session resumed from an older start date (loadSessionsWithActivityToday)", async () => {
    const todayStart = localStartOfDay();
    const todayKey = localDateKey(todayStart);
    const olderKey = localDateKey(todayStart - 2 * 24 * 60 * 60 * 1000);
    // Started three days ago and resumed today, so its filename date is older
    // than the 2-day overlap window. Only loadSessionsWithActivityToday() returns it.
    const resumed = {
      sessionId: 'resumed-1',
      startTime: todayStart - 3 * 24 * 60 * 60 * 1000,
      endTime: todayStart + 10_000,
      estimatedCostUsd: 8.25,
      costByDayUsd: { [olderKey]: 7, [todayKey]: 1.25 },
      antiPatterns: [{}, {}, {}],
      timeline: [
        { timestamp: todayStart - 3 * 24 * 60 * 60 * 1000, toolName: 'Read' },
        { timestamp: todayStart - 24 * 60 * 60 * 1000, toolName: 'Read' },
        { timestamp: todayStart + 1_000, toolName: 'Read' },
      ],
    };
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [],
        loadSessionsWithActivityToday: () => [resumed],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { totalCostUsd: number; antiPatternCount: number };
    // Today's bucket only: 1.25, not the lifetime 8.25 nor the older day's 7.
    expect(parsed.totalCostUsd).toBeCloseTo(1.25, 6);
    expect(parsed.antiPatternCount).toBe(0);
  });

  it("counts today's tool calls of a session that started before midnight", async () => {
    const todayStart = localStartOfDay();
    const crossMidnight = {
      sessionId: 'cross-midnight',
      startTime: todayStart - 30 * 60_000,
      endTime: todayStart + 10 * 60_000,
      estimatedCostUsd: 1,
      antiPatterns: [],
      timeline: [
        { timestamp: todayStart - 20 * 60_000, durationMs: 10, toolName: 'Read' },
        { timestamp: todayStart + 5 * 60_000, durationMs: 10, toolName: 'Read' },
        { timestamp: todayStart + 6 * 60_000, durationMs: 10, toolName: 'Read' },
      ],
    };
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [crossMidnight],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as { toolCallCount: number };
    expect(parsed.toolCallCount).toBe(2);
  });

  it('keeps the lifetime anti-pattern count of a session that started within the last day', async () => {
    const todayStart = localStartOfDay();
    const todayKey = localDateKey(todayStart);
    const recent = {
      sessionId: 'resumed-recent',
      startTime: todayStart - 12 * 60 * 60 * 1000,
      endTime: todayStart + 10_000,
      estimatedCostUsd: 2,
      costByDayUsd: { [todayKey]: 2 },
      antiPatterns: [{}, {}],
      timeline: [
        { timestamp: todayStart - 12 * 60 * 60 * 1000, toolName: 'Read' },
        { timestamp: todayStart + 1_000, toolName: 'Read' },
      ],
    };
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [],
        loadSessionsWithActivityToday: () => [recent],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { antiPatternCount: number };
    expect(parsed.antiPatternCount).toBe(2);
  });

  describe('forecast anchor', () => {
    const HOUR = 60 * 60 * 1000;
    const dayStart = localStartOfDay(Date.now());
    const todayKey = localDateKey(dayStart + 12 * HOUR);
    const at = (h: number, m = 0, sec = 0) => dayStart + h * HOUR + m * 60_000 + sec * 1000;
    const tool = (timestamp: number) => ({ timestamp, durationMs: null, toolName: 'Read' });

    async function forecastAt(
      nowMs: number,
      session: Record<string, unknown> | Record<string, unknown>[],
      buffer: Record<string, unknown>[] = [],
    ): Promise<number | null> {
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
      try {
        const sessions = Array.isArray(session) ? session : [session];
        const handler = createApiHandler({
          localStore: { peekAllBuffers: () => buffer },
          sessionStore: {
            loadTodaySessions: () => sessions.filter((s) => (s.startTime as number) >= dayStart),
            loadSessionsOverlappingToday: () => sessions,
            listSessions: () => [],
            loadSession: () => null,
          } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
        });
        const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
        const { res, status, body } = fakeRes();
        await handler(req, res);
        expect(status()).toBe(200);
        return (JSON.parse(body()) as { forecastEndOfDayUsd: number | null }).forecastEndOfDayUsd;
      } finally {
        nowSpy.mockRestore();
      }
    }

    it('anchors at the persisted first spend today, matching /api/cost, when spend predates the first tool call', async () => {
      const forecast = await forecastAt(at(12), {
        sessionId: 'spend-before-tools',
        startTime: at(9),
        endTime: at(12),
        estimatedCostUsd: 1,
        costByDayUsd: { [todayKey]: 1 },
        firstActivityByDayMs: { [todayKey]: at(9) },
        timeline: [tool(at(9, 29, 47))],
      });
      expect(forecast).toBe(5);
    });

    it('anchors at the earliest first spend across two sessions', async () => {
      const session = (id: string, firstH: number) => ({
        sessionId: id,
        startTime: at(firstH),
        endTime: at(12),
        estimatedCostUsd: 1,
        costByDayUsd: { [todayKey]: 1 },
        firstActivityByDayMs: { [todayKey]: at(firstH) },
      });
      const forecast = await forecastAt(at(12), [session('later', 10), session('earlier', 8)]);
      expect(forecast).toBe(8);
    });

    it('does not dilute the rate with idle time between process start and the first spend', async () => {
      const forecast = await forecastAt(at(16), {
        sessionId: 'idle-window',
        startTime: at(8),
        endTime: at(16),
        estimatedCostUsd: 1,
        costByDayUsd: { [todayKey]: 1 },
        firstActivityByDayMs: { [todayKey]: at(15) },
        timeline: [tool(at(15, 10))],
      });
      expect(forecast).toBe(9);
    });

    it('anchors a resumed cross-midnight session at its persisted first spend today, not its first tool call today', async () => {
      const yesterdayKey = localDateKey(dayStart - 2 * HOUR);
      const forecast = await forecastAt(at(12), {
        sessionId: 'resumed-cross-midnight',
        startTime: dayStart - 2 * HOUR,
        endTime: at(12),
        estimatedCostUsd: 5,
        costByDayUsd: { [yesterdayKey]: 3, [todayKey]: 2 },
        firstActivityByDayMs: { [yesterdayKey]: dayStart - 2 * HOUR, [todayKey]: at(10) },
        timeline: [tool(dayStart - HOUR), tool(at(11, 30))],
      });
      expect(forecast).toBe(14);
    });

    const spender = {
      sessionId: 'spender',
      startTime: at(9),
      endTime: at(12),
      estimatedCostUsd: 1,
      costByDayUsd: { [todayKey]: 1 },
      firstActivityByDayMs: { [todayKey]: at(9) },
      timeline: [tool(at(9, 30))],
    };

    it('does not anchor the day at a zero-spend session or a buffer event without cost', async () => {
      const hookOnly = {
        sessionId: 'hook-only',
        startTime: at(7),
        endTime: at(12),
        estimatedCostUsd: 0,
        timeline: [tool(at(7))],
      };
      const buffer = [
        { mode: 'pre', sessionId: 'buffered', tool: 'Read', timestamp: at(6) },
        { mode: 'post', sessionId: 'buffered', tool: 'Read', timestamp: at(6, 1) },
        { mode: 'token', sessionId: 'buffered', timestamp: at(6, 2), model: 'claude-sonnet-4' },
      ];
      expect(await forecastAt(at(12), [spender, hookOnly], buffer)).toBe(5);
    });

    it.each([
      ['costs something', { inputTokens: 1000, outputTokens: 100 }],
      ['only reads from the cache', { cacheReadTokens: 1_000_000 }],
    ])('anchors the day at a buffered token event that %s', async (_label, tokens) => {
      const buffer = [
        {
          mode: 'token',
          sessionId: 'buffered',
          timestamp: at(6),
          model: 'claude-sonnet-4',
          ...tokens,
        },
      ];
      expect(await forecastAt(at(12), [spender], buffer)).toBe(3);
    });

    it('falls back to the first tool call today when a merged summary has no key for today', async () => {
      const yesterdayKey = localDateKey(dayStart - 2 * HOUR);
      const forecast = await forecastAt(at(12), {
        ...spender,
        sessionId: 'merged-legacy',
        firstActivityByDayMs: { [yesterdayKey]: dayStart - 2 * HOUR },
        timeline: [tool(at(11))],
      });
      expect(forecast).toBe(13);
    });

    it('clamps a persisted anchor before today to the start of today', async () => {
      const forecast = await forecastAt(at(12), {
        ...spender,
        sessionId: 'skewed-anchor',
        firstActivityByDayMs: { [todayKey]: dayStart - 3 * HOUR },
      });
      expect(forecast).toBe(2);
    });

    it('falls back to the earliest tool call today, ignoring yesterday, when the summary has no anchor', async () => {
      const forecast = await forecastAt(at(12), {
        sessionId: 'legacy-many-calls',
        startTime: dayStart - HOUR,
        endTime: at(12),
        estimatedCostUsd: 1,
        costByDayUsd: { [todayKey]: 1 },
        timeline: [tool(at(11)), tool(dayStart - HOUR), tool(at(10))],
      });
      expect(forecast).toBe(7);
    });
  });

  it('returns forecastEndOfDayUsd null when there is no activity today from any source', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as { forecastEndOfDayUsd: number | null };
    expect(parsed.forecastEndOfDayUsd).toBeNull();
  });

  it("tops up dailyFirstActivityMs from this process's own CostTracker when neither the buffer nor persisted sessions have it", async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      costTracker: {
        getMetrics: () => ({ sessionTotalCostUsd: 0 }),
        getCostForDay: () => 9,
        getFirstActivityMsForDay: () => Date.now() - 30 * 60_000,
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as {
      totalCostUsd: number;
      forecastEndOfDayUsd: number | null;
    };
    expect(parsed.totalCostUsd).toBeCloseTo(9, 3);
    expect(parsed.forecastEndOfDayUsd).not.toBeNull();
    expect(parsed.forecastEndOfDayUsd as number).toBeGreaterThanOrEqual(parsed.totalCostUsd);
  });

  type SessionStatusPayload = {
    sessionStatus: {
      counts: Record<string, number>;
      sessionIds: Record<string, readonly string[]>;
    };
  };

  it('marks a live session needing input when its last tool call is AskUserQuestion', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          {
            mode: 'post',
            sessionId: 'needs-input-1',
            timestamp: startMs + 10_000,
            tool: 'AskUserQuestion',
          },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => ['needs-input-1'],
        getSessionName: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.counts.needs_input).toBe(1);
    expect(parsed.sessionStatus.sessionIds.needs_input).toEqual(['needs-input-1']);
    expect(parsed.sessionStatus.counts.working).toBe(0);
  });

  it('marks a completed session with an unmerged PR create as ready_for_review', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'pr-session-1',
            timeline: [
              {
                timestamp: startMs + 10_000,
                durationMs: 500,
                toolName: 'Bash',
                success: true,
                command: 'gh pr create --fill',
              },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.counts.ready_for_review).toBe(1);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['pr-session-1']);
  });

  it.each([
    ['stays ready_for_review', [], ['yday-pr'], []],
    ['clears ready_for_review once it merges today', ['gh pr merge 42 --squash'], [], ['yday-pr']],
  ])('a PR created yesterday %s', async (_name, todayCommands, ready, completed) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();
    const bash = (timestamp: number, command: string, extra = {}) => ({
      timestamp,
      durationMs: 500,
      toolName: 'Bash',
      success: true,
      command,
      ...extra,
    });

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'yday-pr',
            timeline: [
              bash(startMs - 3_600_000, 'gh pr create --fill', { createdPrNumber: '42' }),
              bash(startMs + 10_000, 'ls'),
              ...todayCommands.map((c, i) => bash(startMs + 20_000 + i, c)),
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(ready);
    expect(parsed.sessionStatus.sessionIds.completed).toEqual(completed);
  });

  it('clears ready_for_review once the PR number captured at create is merged', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'pr-merged-1',
            timeline: [
              {
                timestamp: startMs + 10_000,
                durationMs: 500,
                toolName: 'Bash',
                success: true,
                command: 'gh pr create --fill',
                createdPrNumber: '42',
              },
              {
                timestamp: startMs + 20_000,
                durationMs: 500,
                toolName: 'Bash',
                success: true,
                command: 'gh pr merge 42 --squash',
              },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    expect(parsed.sessionStatus.sessionIds.completed).toEqual(['pr-merged-1']);
  });

  const prSession = (
    sessionId: string,
    offsetMs: number,
    command: string,
    extra: {
      repoName?: string;
      cwd?: string;
      createdPrNumber?: string;
      createdPrRepo?: string;
      success?: boolean;
      runInBackground?: boolean;
    },
  ) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return {
      sessionId,
      repoName: extra.repoName,
      timeline: [
        {
          timestamp: startOfDay.getTime() + offsetMs,
          durationMs: 500,
          toolName: 'Bash',
          success: extra.success ?? true,
          command,
          cwd: extra.cwd,
          createdPrNumber: extra.createdPrNumber,
          createdPrRepo: extra.createdPrRepo,
          runInBackground: extra.runInBackground,
        },
      ],
    };
  };

  const statusFor = async (
    sessions: { timeline: { timestamp: number }[] }[],
  ): Promise<SessionStatusPayload> => {
    const latest = Math.max(...sessions.flatMap((s) => s.timeline.map((e) => e.timestamp)));
    if (latest > localStartOfDay() + LATEST_FIXTURE_OFFSET_MS) {
      throw new Error('A fixture sits past LATEST_FIXTURE_OFFSET_MS: raise it.');
    }
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => sessions,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    return JSON.parse(body()) as SessionStatusPayload;
  };

  it('clears ready_for_review when the same repo merges the PR from another session', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr merge 42 --squash', { repoName: 'acme/app' }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    expect([...parsed.sessionStatus.sessionIds.completed].sort()).toEqual(['creator', 'merger']);
  });

  const mcpPrSession = (
    sessionId: string,
    offsetMs: number,
    entry: Record<string, unknown>,
    cwd?: string,
  ) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return {
      sessionId,
      repoName: 'acme/app',
      timeline: [
        {
          timestamp: startOfDay.getTime() + offsetMs,
          durationMs: 500,
          success: true,
          cwd,
          ...entry,
        },
      ],
    };
  };
  const mcpCreate = { toolName: 'mcp__github__create_pull_request', createdPrNumber: '42' };
  const mcpMerge = { toolName: 'mcp__github__merge_pull_request', mcpPrNumber: '42' };

  it('clears ready_for_review when the PR is opened and merged through the GitHub MCP server', async () => {
    const parsed = await statusFor([
      mcpPrSession('creator', 10_000, { ...mcpCreate, mcpPrRepo: 'acme/app' }),
      mcpPrSession('merger', 20_000, { ...mcpMerge, mcpPrRepo: 'acme/app' }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    expect([...parsed.sessionStatus.sessionIds.completed].sort()).toEqual(['creator', 'merger']);
  });

  describe('GitHub MCP PRs in a fork clone (origin fork/app, upstream acme/app)', () => {
    let root: string;
    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-1088-')));
      const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
      const git = (...args: string[]) =>
        spawnSync('git', args, { cwd: root, env, stdio: 'ignore' });
      git('init', '-q');
      git('remote', 'add', 'origin', 'https://github.com/fork/app.git');
      git('remote', 'add', 'upstream', 'https://github.com/acme/app.git');
    });
    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('clears ready_for_review when the merge names the upstream repo', async () => {
      const parsed = await statusFor([
        mcpPrSession('creator', 10_000, { ...mcpCreate, mcpPrRepo: 'acme/app' }, root),
        mcpPrSession('merger', 20_000, { ...mcpMerge, mcpPrRepo: 'acme/app' }, root),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
      expect([...parsed.sessionStatus.sessionIds.completed].sort()).toEqual(['creator', 'merger']);
    });

    it('keeps ready_for_review when the merge names a repo that is not one of its remotes', async () => {
      const parsed = await statusFor([
        mcpPrSession('creator', 10_000, { ...mcpCreate, mcpPrRepo: 'acme/app' }, root),
        mcpPrSession('merger', 20_000, { ...mcpMerge, mcpPrRepo: 'acme/other' }, root),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });
  });

  describe('two separate clones of one GitHub repo', () => {
    let roots: string[];
    const clone = (remote: string): string => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-874-')));
      const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
      spawnSync('git', ['init', '-q'], { cwd: root, env, stdio: 'ignore' });
      spawnSync('git', ['remote', 'add', 'origin', remote], { cwd: root, env, stdio: 'ignore' });
      roots.push(root);
      return root;
    };
    beforeEach(() => {
      roots = [];
    });
    afterEach(() => {
      for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    });
    const create = { createdPrNumber: '42', createdPrRepo: 'acme/app' };

    it('clears ready_for_review when the PR created in one clone is merged from the other', async () => {
      const a = clone('https://github.com/acme/app.git');
      const b = clone('git@github.com:Acme/App.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, ...create }),
        prSession('merger', 20_000, 'gh pr merge 42 --squash', { cwd: b }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
      expect([...parsed.sessionStatus.sessionIds.completed].sort()).toEqual(['creator', 'merger']);
    });

    it('clears ready_for_review when the merge names the repo with -R from outside any clone', async () => {
      const a = clone('https://github.com/acme/app.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, ...create }),
        prSession('merger', 20_000, 'gh pr merge 42 -R acme/app', { cwd: os.tmpdir() }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    });

    it('keeps ready_for_review when the other clone merges the same number in another repo', async () => {
      const a = clone('https://github.com/acme/app.git');
      const b = clone('https://github.com/acme/other.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, ...create }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: b }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });

    it('keeps ready_for_review when a merge in the same clone names another repo with -R', async () => {
      const a = clone('https://github.com/acme/app.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, ...create }),
        prSession('merger', 20_000, 'gh pr merge 42 -R acme/other', { cwd: a }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });

    it('keeps ready_for_review when a PR created against another repo shares a number with a merge in the same clone', async () => {
      const a = clone('https://github.com/acme/app.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', {
          cwd: a,
          createdPrNumber: '42',
          createdPrRepo: 'acme/upstream',
        }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: a }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });

    it('clears ready_for_review when its own clone has several remotes and no default, so the merge has no repo', async () => {
      const a = clone('https://github.com/fork/app.git');
      const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
      spawnSync('git', ['remote', 'add', 'upstream', 'https://github.com/acme/app.git'], {
        cwd: a,
        env,
        stdio: 'ignore',
      });
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, ...create }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: a }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    });

    it('keeps ready_for_review for a create saved before its repo was recorded', async () => {
      const a = clone('https://github.com/acme/app.git');
      const b = clone('https://github.com/acme/app.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, createdPrNumber: '42' }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: b }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });

    it('still clears a create saved before its repo was recorded when its own clone merges it', async () => {
      const a = clone('https://github.com/acme/app.git');
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: a, createdPrNumber: '42' }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: a }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    });
  });

  describe('a PR closed without merging', () => {
    let root: string;
    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-close-')));
      const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
      spawnSync('git', ['init', '-q'], { cwd: root, env, stdio: 'ignore' });
      spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], {
        cwd: root,
        env,
        stdio: 'ignore',
      });
    });
    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });
    type Step = string | [string, { success?: boolean; runInBackground?: boolean; cwd?: string }];
    const readyAfter = async (
      steps: Step[],
      createAtMs = 10_000,
      createdPrRepo: string | null = 'acme/app',
    ): Promise<readonly string[]> => {
      const parsed = await statusFor([
        prSession('creator', createAtMs, 'gh pr create --fill', {
          cwd: root,
          createdPrNumber: '42',
          createdPrRepo: createdPrRepo ?? undefined,
        }),
        ...steps.map((step, i) => {
          const [command, extra] = typeof step === 'string' ? [step, {}] : step;
          return prSession(`step-${i}`, 20_000 + i * 1_000, command, { cwd: root, ...extra });
        }),
      ]);
      return parsed.sessionStatus.sessionIds.ready_for_review;
    };

    it.each([
      'gh pr close 42',
      'gh pr close https://github.com/acme/app/pull/42',
      'gh pr close 42 --delete-branch',
      'gh pr close 42 -c "superseded by #43"',
      'gh pr close 42 -c "merge #43 with --auto instead"',
      'git fetch origin && gh pr close 42',
      'gh pr close 42 -R acme/app',
      'gh pr merge https://github.com/acme/app/pull/42 --squash',
    ])('clears ready_for_review after `%s`', async (command) => {
      expect(await readyAfter([command])).toEqual([]);
    });

    it.each<[string, Step]>([
      ['failed', ['gh pr close 42', { success: false }]],
      ['ran in the background', ['gh pr close 42', { runInBackground: true }]],
      ['exit status is hidden by a pipe', 'gh pr close 42 | tail -1'],
      ['named another repo', 'gh pr close 42 -R acme/other'],
      ['URL named another repo', 'gh pr close https://github.com/acme/other/pull/42'],
    ])('keeps ready_for_review when the close %s', async (_name, step) => {
      expect(await readyAfter([step])).toEqual(['creator']);
    });

    it('clears ready_for_review when the close names the PR by URL from outside any clone', async () => {
      const url = 'https://github.com/acme/app/pull/42';
      expect(await readyAfter([[`gh pr close ${url}`, { cwd: os.tmpdir() }]])).toEqual([]);
    });

    it('matches a close by URL to a create saved before its repo was recorded only when the URL names the clone', async () => {
      const close = (repo: string) => `gh pr close https://github.com/${repo}/pull/42`;
      expect(await readyAfter([close('acme/app')], 10_000, null)).toEqual([]);
      expect(await readyAfter([close('acme/other')], 10_000, null)).toEqual(['creator']);
    });

    it('counts a close from another clone saved in the same millisecond as the create', async () => {
      const parsed = await statusFor([
        prSession('closer', 10_000, 'gh pr close https://github.com/acme/app/pull/42', {
          cwd: os.tmpdir(),
        }),
        prSession('creator', 10_000, 'gh pr create --fill', {
          cwd: root,
          createdPrNumber: '42',
          createdPrRepo: 'acme/app',
        }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    });

    it('matches a close by a URL with a port to the create on that host', async () => {
      const close = (repo: string) => `gh pr close https://ghe.example.com:8443/${repo}/pull/42`;
      const ghe = 'ghe.example.com/acme/app';
      expect(await readyAfter([close('acme/app')], 10_000, ghe)).toEqual([]);
      expect(await readyAfter([close('acme/other')], 10_000, ghe)).toEqual(['creator']);
      expect(await readyAfter([close('acme/other')])).toEqual(['creator']);
    });

    it('keeps ready_for_review when the close came before the PR was created', async () => {
      expect(await readyAfter(['gh pr close 42'], 30_000)).toEqual(['creator']);
    });

    it('puts the PR back in ready_for_review once it is reopened', async () => {
      expect(await readyAfter(['gh pr close 42', 'gh pr reopen 42'])).toEqual(['creator']);
      expect(await readyAfter(['gh pr close 42 && gh pr reopen 42'])).toEqual(['creator']);
    });

    it('keeps the PR closed when its reopen failed', async () => {
      expect(await readyAfter(['gh pr close 42', ['gh pr reopen 42', { success: false }]])).toEqual(
        [],
      );
    });

    it('clears it again when the reopened PR is closed or merged', async () => {
      expect(await readyAfter(['gh pr close 42', 'gh pr reopen 42', 'gh pr close 42'])).toEqual([]);
      expect(await readyAfter(['gh pr close 42 && gh pr reopen 42 && gh pr merge 42'])).toEqual([]);
    });
  });

  describe('sessions that started before today', () => {
    const statusWithEarlierSessions = async (
      today: unknown[],
      withActivityToday: unknown[],
    ): Promise<SessionStatusPayload> => {
      const handler = createApiHandler({
        localStore: { peekAllBuffers: () => [] },
        sessionStore: {
          loadTodaySessions: () => today,
          loadSessionsWithActivityToday: () => withActivityToday,
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
      const { res, body } = fakeRes();
      await handler(req, res);
      return JSON.parse(body()) as SessionStatusPayload;
    };
    const startedYesterday = <T extends { timeline: object[] }>(session: T) => {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const startTime = startOfDay.getTime() - 3_600_000;
      return { ...session, startTime, endTime: 0 };
    };

    it("clears ready_for_review when a session that started yesterday merges today's PR", async () => {
      const creator = prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
        createdPrRepo: 'acme/app',
      });
      const merger = startedYesterday(
        prSession('merger', 20_000, 'gh pr merge 42 -R acme/app', { repoName: 'acme/app' }),
      );
      const parsed = await statusWithEarlierSessions([creator], [creator, merger]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
      expect([...parsed.sessionStatus.sessionIds.completed].sort()).toEqual(['creator', 'merger']);
    });

    it('marks a session that started yesterday and opened a PR today as ready_for_review', async () => {
      const creator = startedYesterday(
        prSession('creator', 10_000, 'gh pr create --fill', {
          repoName: 'acme/app',
          createdPrNumber: '42',
          createdPrRepo: 'acme/app',
        }),
      );
      const parsed = await statusWithEarlierSessions([], [creator]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    });
  });

  it('keeps ready_for_review when the same PR number is merged in a different repo', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr merge 42', { repoName: 'acme/other' }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it('keeps ready_for_review when a piped merge exits 0 but the merge itself may have failed', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr merge 42 --squash 2>&1 | tail -5', {
        repoName: 'acme/app',
      }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it('keeps ready_for_review when the merge ran in the background', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr checks 42 --watch && gh pr merge 42 --squash', {
        repoName: 'acme/app',
        runInBackground: true,
      }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it('matches a merge run from the primary checkout to a PR created in a linked worktree', async () => {
    const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
    const git = (cwd: string, ...args: string[]) =>
      spawnSync('git', args, { cwd, env, stdio: 'ignore' });
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-773-')));
    const primary = path.join(root, 'primary');
    const linked = path.join(root, 'linked');
    try {
      fs.mkdirSync(primary);
      git(primary, 'init', '-q');
      git(
        primary,
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        'commit',
        '--allow-empty',
        '-qm',
        'i',
      );
      git(primary, 'worktree', 'add', '-q', linked);

      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', { cwd: linked, createdPrNumber: '42' }),
        prSession('merger', 20_000, 'gh pr merge 42', { cwd: primary }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not match a merge to a create across sessions when neither has a repo', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', { createdPrNumber: '42' }),
      prSession('merger', 20_000, 'gh pr merge 42', {}),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  // Claude Code reports a non-zero `gh pr merge` (pending checks, a conflict,
  // branch protection) through PostToolUseFailure, persisted as success: false.
  it('keeps ready_for_review when another session in the same repo fails to merge the PR', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr merge 42 --squash', {
        repoName: 'acme/app',
        success: false,
      }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it.each(['gh pr merge 42 --auto --squash', 'gh pr merge 42 --disable-auto'])(
    'keeps ready_for_review when `%s` only toggles auto-merge',
    async (command) => {
      const parsed = await statusFor([
        prSession('creator', 10_000, 'gh pr create --fill', {
          repoName: 'acme/app',
          createdPrNumber: '42',
        }),
        prSession('merger', 20_000, command, { repoName: 'acme/app' }),
      ]);
      expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
    },
  );

  it.each([
    'gh pr merge 42 -R acme/other',
    'gh pr merge 42 --repo=acme/other --squash',
    'GH_REPO=acme/other gh pr merge 42',
  ])('keeps ready_for_review when `%s` merges the same number in another repo', async (command) => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, command, { repoName: 'acme/app' }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it('resolves no worktree identity for buffer tool calls that record no git or PR activity', async () => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const outsideRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-773-no-repo-')));
    const bufferEvents = Array.from({ length: 5 }, (_, i) => {
      const base = {
        sessionId: 'reader',
        toolUseId: `read-${i}`,
        tool: 'Read',
        cwd: outsideRepo,
        timestamp: startOfDay.getTime() + 10_000 + i,
      };
      return [
        { ...base, mode: 'pre', toolInput: { file_path: path.join(outsideRepo, `f${i}`) } },
        { ...base, mode: 'post', success: true },
      ];
    }).flat();
    const resolveSpy = jest.spyOn(WorktreeIdentityResolver.prototype, 'resolve');
    try {
      const handler = createApiHandler({
        localStore: { peekAllBuffers: () => bufferEvents },
        sessionStore: {
          loadTodaySessions: () => [],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
      const { res, status } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
      fs.rmSync(outsideRepo, { recursive: true, force: true });
    }
  });

  it('keeps ready_for_review for a PR created in another repo with -R when the cwd repo merges that number', async () => {
    const parsed = await statusFor([
      prSession('creator', 10_000, 'gh pr create --fill -R acme/other', {
        repoName: 'acme/app',
        createdPrNumber: '42',
      }),
      prSession('merger', 20_000, 'gh pr merge 42', { repoName: 'acme/app' }),
    ]);
    expect(parsed.sessionStatus.sessionIds.ready_for_review).toEqual(['creator']);
  });

  it('marks a live session with ordinary tool calls as working', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'working-1', timestamp: startMs + 10_000, tool: 'Read' },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      liveSessionRegistry: {
        getLiveSessions: () => ['working-1'],
        getSessionName: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.counts.working).toBe(1);
    expect(parsed.sessionStatus.sessionIds.working).toEqual(['working-1']);
  });

  it('marks a completed session with no PR activity as completed', async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'plain-1',
            timeline: [
              { timestamp: startMs + 10_000, durationMs: 50, toolName: 'Read', success: true },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.counts.completed).toBe(1);
    expect(parsed.sessionStatus.sessionIds.completed).toEqual(['plain-1']);
  });

  it('reports every status key, zero and empty, when no sessions are seen today', async () => {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as SessionStatusPayload;
    expect(parsed.sessionStatus.counts).toEqual({
      needs_input: 0,
      ready_for_review: 0,
      working: 0,
      completed: 0,
    });
    expect(parsed.sessionStatus.sessionIds).toEqual({
      needs_input: [],
      ready_for_review: [],
      working: [],
      completed: [],
    });
  });
});

describe('api-handler GET /api/workflows', () => {
  it('returns 503 unavailable when workflowStore dep is absent', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/workflows' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'workflowStore' });
  });

  it('passes since/run_source/status query params through to listRuns() unchanged, and returns a bare array', async () => {
    const fakeRow = {
      workflow_run_id: 'wf_abc12345-6dd',
      parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      task_id: null,
      workflow_name: 'sample',
      status: 'completed',
      incomplete: false,
      error_reason: null,
      default_model: 'claude-opus-4-7',
      started_at: 1_781_652_144_959,
      duration_ms: 745_892,
      agent_count: 2,
      total_tokens: 826_463,
      total_usd: null,
      declared_phases: null,
      observed_phases: 1,
      declared_parallel_widths: [],
      token_reconciliation_delta: null,
      run_source: 'script',
      script_path: null,
      workflow_json_path: '/tmp/wf_abc12345-6dd.json',
    };
    const listRunsSpy = jest.fn(() => [fakeRow]);
    const handler = createApiHandler({
      workflowStore: {
        listRuns: listRunsSpy,
        getRun: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['workflowStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/workflows?since=1000&run_source=agent_tool&status=incomplete',
    } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(listRunsSpy).toHaveBeenCalledWith({
      since: 1000,
      runSource: 'agent_tool',
      status: 'incomplete',
    });
    const parsed = JSON.parse(body());
    // Bare array, not { runs: [...] } — the SPA feeds this straight into
    // Array.isArray().
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].runId).toBe('wf_abc12345-6dd');
  });

  // An unfinished/killed run's duration_ms is null (unknown), not 0 — the
  // DTO must pass that null through unchanged rather than defaulting it.
  it('passes a null duration_ms through as durationMs: null, not 0', async () => {
    const fakeRow = {
      workflow_run_id: 'wf_abc12345-6dd',
      parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      task_id: null,
      workflow_name: 'sample',
      status: 'running',
      incomplete: true,
      error_reason: null,
      default_model: 'claude-opus-4-7',
      started_at: 1_781_652_144_959,
      duration_ms: null,
      agent_count: 2,
      total_tokens: 826_463,
      total_usd: null,
      declared_phases: null,
      observed_phases: 1,
      declared_parallel_widths: [],
      token_reconciliation_delta: null,
      run_source: 'script',
      script_path: null,
      workflow_json_path: '/tmp/wf_abc12345-6dd.json',
    };
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [fakeRow],
        getRun: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['workflowStore'],
    });
    const req = { method: 'GET', url: '/api/workflows' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed[0].durationMs).toBeNull();
  });
});

describe('api-handler GET /api/observability-health', () => {
  it('returns 503 unavailable when observabilityHealth dep is absent', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/observability-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'observabilityHealth' });
  });

  it('passes through observabilityHealth.getSnapshot()', async () => {
    const snapshot = {
      watcherActive: true,
      filesWatched: 3,
      parseErrors: 0,
      watcherDisabledByLock: false,
      costSelfCheckDeltaPct: null,
      watcherDisabledReason: null,
      platformDetectionFellBack: false,
    };
    const handler = createApiHandler({
      observabilityHealth: { getSnapshot: () => snapshot },
    });
    const req = { method: 'GET', url: '/api/observability-health' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(snapshot);
  });
});

describe('api-handler GET /api/workflows/:runId', () => {
  it('returns 503 unavailable when workflowStore dep is absent', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/workflows/wf_abc12345-6dd' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'workflowStore' });
  });

  it('returns 404 {error:"not_found"} when getRun() returns null', async () => {
    const handler = createApiHandler({
      workflowStore: { listRuns: () => [], getRun: () => null },
    });
    const req = { method: 'GET', url: '/api/workflows/wf_nonexistent' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
    expect(JSON.parse(body())).toEqual({ error: 'not_found' });
  });

  it('maps the run + agents + topology fields to their DTO shape when found', async () => {
    const runRow = {
      workflow_run_id: 'wf_abc12345-6dd',
      parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      task_id: 'task-1',
      workflow_name: 'sample',
      status: 'completed',
      incomplete: false,
      error_reason: null,
      default_model: 'claude-opus-4-7',
      started_at: 1_781_652_144_959,
      duration_ms: 745_892,
      agent_count: 1,
      total_tokens: 137_810,
      total_usd: 4.56,
      declared_phases: 2,
      observed_phases: 1,
      declared_parallel_widths: [1, 'dynamic'],
      token_reconciliation_delta: null,
      run_source: 'script',
      script_path: null,
      workflow_json_path: '/tmp/wf_abc12345-6dd.json',
      agents: [
        {
          agent_id: 'a45d96d201bf2f1ef',
          label: 'investigate:hooks-coverage',
          phase_index: 1,
          phase_title: 'Investigate',
          model: 'claude-opus-4-7',
          state: 'done',
          attempt: 1,
          duration_ms: 222_186,
          tokens: 137_810,
          tool_calls: 35,
          started_at: 1,
        },
      ],
      topology: {
        workflowName: 'sample',
        declaredPhases: 2,
        declaredParallelWidths: [1, 'dynamic'],
      },
    };
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: (runId: string) => (runId === 'wf_abc12345-6dd' ? runRow : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['workflowStore'],
    });
    const req = { method: 'GET', url: '/api/workflows/wf_abc12345-6dd' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.run.runId).toBe('wf_abc12345-6dd');
    expect(parsed.run.taskId).toBe('task-1');
    expect(parsed.run.totalUsd).toBeCloseTo(4.56, 2);
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].agentId).toBe('a45d96d201bf2f1ef');
    expect(parsed.topology).toEqual(runRow.topology);
  });
});

describe('api-handler GET /api/concurrency (96-bucket grid)', () => {
  function midnightToday(): number {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function makeLiveRegistry(): NonNullable<
    Parameters<typeof createApiHandler>[0]['liveSessionRegistry']
  > {
    return {
      getLiveSessions: () => [],
      getTodaySessionIds: () => [],
      getSessionName: () => null,
      getLastActivity: () => null,
    };
  }

  // Build a session timeline covering [fromMin, toMin] (minutes past local
  // midnight) with one tool-call sample per minute. Since samples sit ≤ the
  // 3-minute ACTIVITY_WINDOW_MS apart, mergeActivityWindows() folds them into a
  // single activity window [fromMin, toMin + 3min] — the same model the headline
  // peak uses, so the chart's tallest column equals the headline peak.
  function makeTimeline(fromMin: number, toMin: number): Array<{ timestamp: number }> {
    const start = midnightToday();
    const entries: Array<{ timestamp: number }> = [];
    for (let m = fromMin; m <= toMin; m++) entries.push({ timestamp: start + m * 60_000 });
    return entries;
  }

  function makeBufferRecord(sessionId: string, atMin: number): ToolCallRecord {
    return {
      id: `r-${sessionId}-${atMin}`,
      sessionId,
      toolName: 'Read',
      toolUseId: `tu-${sessionId}-${atMin}`,
      timestamp: midnightToday() + atMin * 60_000,
      durationMs: 100,
      success: true,
    };
  }

  it('returns the new bucket shape with exactly 96 buckets at 15-minute spacing', async () => {
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.bucketSizeMs).toBe(900_000);
    expect(result.startTimestamp).toBe(midnightToday());
    expect(Array.isArray(result.buckets)).toBe(true);
    expect(result.buckets).toHaveLength(96);
    // No timeSeries field on the new shape.
    expect(result.timeSeries).toBeUndefined();
    // Bucket spacing must be exactly 15 min and start at midnight.
    for (let i = 0; i < 96; i++) {
      expect(result.buckets[i].timestamp).toBe(midnightToday() + i * 900_000);
      expect(result.buckets[i].count).toBe(0);
    }
  });

  it('computes per-bucket peak concurrent sessions via sweepline', async () => {
    // Activity windows (session timelines, folded to [from, to+3min]):
    //   A active 00:00–00:17 → window [00:00, 00:20]
    //   B active 00:00–00:22 → window [00:00, 00:25]
    //   C active 00:50–00:55 → window [00:50, 00:58]
    // Bucket 0 (00:00–00:15): A + B overlap → peak=2
    // Bucket 1 (00:15–00:30): A ends 00:20, B ends 00:25 → peak=2
    // Bucket 2 (00:30–00:45): no activity → peak=0
    // Bucket 3 (00:45–01:00): only C → peak=1
    const todaySessions = [
      { sessionId: 's-a', timeline: makeTimeline(0, 17) },
      { sessionId: 's-b', timeline: makeTimeline(0, 22) },
      { sessionId: 's-c', timeline: makeTimeline(50, 55) },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => todaySessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.buckets[0].count).toBe(2);
    expect(result.buckets[1].count).toBe(2);
    expect(result.buckets[2].count).toBe(0);
    expect(result.buckets[3].count).toBe(1);
    // Bucket 4 onward have no activity today → all zero
    for (let i = 4; i < 96; i++) {
      expect(result.buckets[i].count).toBe(0);
    }
    // Whole-day peak from buckets equals 2 — the actual concurrent peak.
    const maxBucket = Math.max(...result.buckets.map((b: { count: number }) => b.count));
    expect(maxBucket).toBe(2);
    // peak is still derived from livePeak/historicalPeak (NOT recomputed
    // from buckets), so it's whatever the existing path returned.
    expect(typeof result.peak).toBe('number');
  });

  it('does not exceed overall day peak in any bucket', async () => {
    // 5 sessions all active inside bucket 0 → bucket peak=5, day peak=5.
    // Session i active [i, i+5]min → window [i, i+8]; all overlap around
    // [00:04, 00:08], entirely within bucket 0.
    const todaySessions = Array.from({ length: 5 }, (_v, i) => ({
      sessionId: `s-${i}`,
      timeline: makeTimeline(i, i + 5),
    }));
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => todaySessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const counts = result.buckets.map((b: { count: number }) => b.count);
    const bucketMax = Math.max(...counts);
    expect(bucketMax).toBe(5);
    // Bucket peak equals day peak when peak occurs within today's window.
    for (const c of counts) expect(c).toBeLessThanOrEqual(bucketMax);
  });

  it('includes a cross-midnight session (started yesterday, still active) via loadSessionsOverlappingToday', async () => {
    // Session started 10min before local midnight and is still active 5min
    // after — loadTodaySessions() would exclude it (filename date = yesterday),
    // but loadSessionsOverlappingToday() must pick it up so its today-portion
    // still counts toward concurrency.
    const crossMidnightSessions = [{ sessionId: 'cross-midnight', timeline: makeTimeline(-10, 5) }];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => crossMidnightSessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // The session is active at 00:00 (bucket 0) regardless of its 00:00-before start.
    expect(result.buckets[0].count).toBe(1);
    const maxBucket = Math.max(...result.buckets.map((b: { count: number }) => b.count));
    expect(maxBucket).toBe(1);
  });

  it('counts a session resumed from an older start date via loadSessionsWithActivityToday, clamped to today', async () => {
    const dayMs = 86_400_000;
    const resumed = {
      sessionId: 'resumed',
      timeline: [{ timestamp: midnightToday() - 10 * dayMs + 60_000 }, ...makeTimeline(60, 70)],
    };
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadSessionsOverlappingToday: () => [],
        loadSessionsWithActivityToday: () => [resumed],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Active 01:00-01:13 → buckets 4 (01:00) through 4 (01:13 fits in 01:00-01:15).
    expect(result.buckets[4].count).toBe(1);
    expect(result.buckets[0].count).toBe(0);
    expect(result.peak).toBe(1);
  });

  it("counts a live session's buffered activity as discrete 3-minute windows, not a continuous span to now", async () => {
    // A live session's not-yet-persisted activity comes from the tool-call
    // buffer. Each cluster of activity is a 3-minute window — an idle gap
    // between clusters is NOT filled (the old span model extended the session
    // to `now`, which over-counted every idle-but-live session).
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['live-1'],
        getTodaySessionIds: () => ['live-1'],
        getSessionName: () => null,
        getLastActivity: () => null,
      },
      toolCallBuffer: {
        // Activity at 00:05 (bucket 0) and again at 00:30 (bucket 2); idle
        // from 00:08 → 00:30 (bucket 1) with no buffered events.
        getRecords: () => [makeBufferRecord('live-1', 5), makeBufferRecord('live-1', 30)],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Window [00:05, 00:08] → bucket 0; window [00:30, 00:33] → bucket 2.
    expect(result.buckets[0].count).toBe(1);
    // Idle bucket 1 is NOT filled — the two windows do not merge across the gap.
    expect(result.buckets[1].count).toBe(0);
    expect(result.buckets[2].count).toBe(1);
    expect(result.buckets[3].count).toBe(0);
  });

  it("still folds in a session's buffered activity once it goes idle past the 3-minute live window", async () => {
    // getLiveSessions() would have evicted this session already (no
    // tool calls for >3 min), but it's still open today — its buffered
    // (not-yet-persisted) activity must still show up in the chart.
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => ['idle-but-open-1'],
        getSessionName: () => null,
        getLastActivity: () => null,
      },
      toolCallBuffer: {
        getRecords: () => [makeBufferRecord('idle-but-open-1', 5)],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.buckets[0].count).toBe(1);
  });

  it('does not double-count a session that appears in both the persisted store and the live buffer', async () => {
    // The same session id contributes a persisted timeline AND a live buffer
    // record. Their timestamps are unioned per id and merged into one window
    // set, so the session can never overlap itself.
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['dup-1'],
        getTodaySessionIds: () => ['dup-1'],
        getSessionName: () => null,
        getLastActivity: () => null,
      },
      toolCallBuffer: {
        // Buffered activity at 00:07 — adjacent to the persisted 00:05–00:06
        // timeline, so it merges into a single window rather than a second one.
        getRecords: () => [makeBufferRecord('dup-1', 7)],
      },
      sessionStore: {
        loadTodaySessions: () => [{ sessionId: 'dup-1', timeline: makeTimeline(5, 6) }],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // One merged window [00:05, 00:10] → bucket 0 count is 1, not 2.
    expect(result.buckets[0].count).toBe(1);
    const maxBucket = Math.max(...result.buckets.map((b: { count: number }) => b.count));
    expect(maxBucket).toBe(1);
  });

  it('counts a bucket peak of 2 when one session ends exactly as another starts (boundary tiebreaker matches headline peak)', async () => {
    // A active 00:00–00:07 → window [00:00, 00:10]; B active 00:10–00:17 →
    // window [00:10, 00:20]. At t=00:10 A's window closes as B's opens. With
    // the open-before-close tiebreaker (+1 fires before -1) the bucket peak is
    // 2 — matching the headline peak semantics. Close-before-open would give 1.
    const todaySessions = [
      { sessionId: 's-a', timeline: makeTimeline(0, 7) },
      { sessionId: 's-b', timeline: makeTimeline(10, 17) },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => todaySessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Bucket 0 (00:00–00:15) contains the boundary touch at 00:10. Peak=2.
    expect(result.buckets[0].count).toBe(2);
    // Bucket peak max should equal day peak (the headline `peak`), not be
    // off by 1 because of a tiebreaker mismatch.
    const maxBucket = Math.max(...result.buckets.map((b: { count: number }) => b.count));
    expect(maxBucket).toBe(2);
  });

  it('counts persisted-timeline and live-buffer activity for one session as separate windows across an idle gap', async () => {
    // The same session has persisted activity 09:00–10:00 and later live
    // buffer activity at 11:00, with an idle gap in between. Both contribute
    // (neither is dropped), but they do NOT merge into one continuous span —
    // the gap reads 0, unlike the old model which extended the session to now.
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['sess-x'],
        getTodaySessionIds: () => ['sess-x'],
        getSessionName: () => null,
        getLastActivity: () => null,
      },
      toolCallBuffer: {
        // Live buffered activity at 11:00 (bucket 44), 60 min after the
        // persisted window closes — well beyond the 3-min merge threshold.
        getRecords: () => [makeBufferRecord('sess-x', 11 * 60)],
      },
      sessionStore: {
        // Persisted activity spans 09:00–10:00.
        loadTodaySessions: () => [{ sessionId: 'sess-x', timeline: makeTimeline(9 * 60, 10 * 60) }],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Persisted window [09:00, 10:03] → buckets 36..40 show >= 1.
    for (let i = 36; i <= 40; i++) {
      expect(result.buckets[i].count).toBeGreaterThanOrEqual(1);
    }
    // Idle gap 10:15–10:45 (buckets 41..42) is NOT filled.
    expect(result.buckets[42].count).toBe(0);
    // Live buffered window [11:00, 11:03] → bucket 44 shows 1.
    expect(result.buckets[44].count).toBe(1);
  });

  it('does not inflate the next bucket when a session ends exactly at a bucket boundary', async () => {
    // Regression: events deferred via `ts < bucketEnd` (not `<=`) left the
    // session's -1 to be processed at the START of the next bucket, after
    // peak was already initialised from the carried-over current=1, so the
    // next bucket falsely read count=1.
    // Session active 00:00–00:12 → window [00:00, 00:15], ending exactly at
    // the 15-min bucket boundary.
    const todaySessions = [{ sessionId: 's-boundary', timeline: makeTimeline(0, 12) }];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => todaySessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Bucket 0 [00:00, 00:15): session was active → count=1.
    expect(result.buckets[0].count).toBe(1);
    // Bucket 1 [00:15, 00:30): session already ended at 00:15 → count=0.
    expect(result.buckets[1].count).toBe(0);
    // All remaining buckets also 0.
    for (let i = 2; i < 96; i++) expect(result.buckets[i].count).toBe(0);
  });

  it('counts a bucket peak of 2 when one session ends exactly as another starts on a bucket grid line', async () => {
    // A active 00:00–00:12 → window [00:00, 00:15]; B active 00:15–00:22 →
    // window [00:15, 00:25]. Unlike the mid-bucket touch test above (t=00:10,
    // inside bucket0), this touch lands EXACTLY on the bucket0/bucket1 grid
    // line: both A's close and B's open fall into bucket1's flush loop
    // (events with ts <= bucketStart). Without tracking peak during that
    // flush, the momentary 2-session overlap is missed and bucket1
    // undercounts to 1.
    const todaySessions = [
      { sessionId: 's-a', timeline: makeTimeline(0, 12) },
      { sessionId: 's-b', timeline: makeTimeline(15, 22) },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => todaySessions,
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Bucket 0 [00:00, 00:15): only A is open → count=1.
    expect(result.buckets[0].count).toBe(1);
    // Bucket 1 [00:15, 00:30): A's close and B's open both land exactly at
    // 00:15 → momentary overlap → count=2.
    expect(result.buckets[1].count).toBe(2);
    const maxBucket = Math.max(...result.buckets.map((b: { count: number }) => b.count));
    expect(maxBucket).toBe(2);
    // The headline peak is derived from these same buckets — it must agree.
    expect(result.peak).toBe(2);
  });

  it('does not raise allTimePeak when synthetic sessions are live', async () => {
    const synthetic = ['local-1', 'proxy-2', 'pending-3'];
    const handler = createApiHandler({
      liveSessionRegistry: {
        ...makeLiveRegistry(),
        getLiveSessions: (options?: { includeSynthetic?: boolean }) =>
          options?.includeSynthetic ? synthetic : [],
        getTodaySessionIds: (options?: { includeSynthetic?: boolean }) =>
          options?.includeSynthetic ? synthetic : [],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.current).toBe(0);
    expect(result.allTimePeak).toBe(0);
  });

  it('allTimePeak counts persisted real sessions only, not overlapping synthetic-id ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alltime-peak-'));
    try {
      const store = new SessionStore({ storagePath: dir });
      const t0 = Date.now() - 3_600_000;
      const timeline = [t0, t0 + 60_000].map((timestamp) => ({
        timestamp,
        toolName: 'Read',
        durationMs: null,
        success: true,
      }));
      for (const sessionId of ['real-a', 'real-b', 'local-1', 'proxy-2', 'pending-3']) {
        saveAsWriter(store, makeSummary({ sessionId, startTime: t0, timeline }));
      }
      const handler = createApiHandler({
        liveSessionRegistry: makeLiveRegistry(),
        sessionStore: store,
      });
      const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      expect(JSON.parse(body()).allTimePeak).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 503 when liveSessionRegistry is missing', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('preserves view=history branch unchanged', async () => {
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency?view=history&days=7' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(Array.isArray(result.dailyPeaks)).toBe(true);
    expect(result.dailyPeaks).toHaveLength(7);
    // history branch must NOT include the new bucket fields
    expect(result.buckets).toBeUndefined();
    expect(result.bucketSizeMs).toBeUndefined();
  });

  it('computes real peak/allTimePeak values from live, historical, and all-time session data', async () => {
    const start = midnightToday();
    const overlapTs = start + 5 * 60_000;
    const historicalSessions = [
      { sessionId: 'h-1', timeline: [{ timestamp: overlapTs }] },
      { sessionId: 'h-2', timeline: [{ timestamp: overlapTs }] },
      { sessionId: 'h-3', timeline: [{ timestamp: overlapTs }] },
    ];
    const allTimeTs = start - 10 * 24 * 60 * 60_000;
    const allTimeSessions = [
      { sessionId: 'a-1', timeline: [{ timestamp: allTimeTs }] },
      { sessionId: 'a-2', timeline: [{ timestamp: allTimeTs }] },
      { sessionId: 'a-3', timeline: [{ timestamp: allTimeTs }] },
      { sessionId: 'a-4', timeline: [{ timestamp: allTimeTs }] },
      { sessionId: 'a-5', timeline: [{ timestamp: allTimeTs }] },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => historicalSessions,
        loadAllSessions: () => allTimeSessions,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // historicalPeak=3 (3 sessions overlapping at the same instant).
    expect(result.peak).toBe(3);
    // allTimePeak = max(historicalPeak=3, allTimePeak=5) = 5.
    expect(result.allTimePeak).toBe(5);
  });

  it("view=history's today value equals the Today view's peak", async () => {
    const sessions = [
      { sessionId: 'd-1', timeline: makeTimeline(5, 10) },
      { sessionId: 'd-2', timeline: makeTimeline(5, 10) },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => sessions,
        loadAllSessions: () => sessions,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const today = fakeRes();
    await handler({ method: 'GET', url: '/api/concurrency' } as IncomingMessage, today.res);
    const history = fakeRes();
    await handler(
      { method: 'GET', url: '/api/concurrency?view=history&days=3' } as IncomingMessage,
      history.res,
    );
    const todayPeak = JSON.parse(today.body()).peak;
    const { dailyPeaks } = JSON.parse(history.body());
    expect(todayPeak).toBe(2);
    expect(dailyPeaks).toHaveLength(3);
    expect(dailyPeaks[2].peak).toBe(todayPeak);
  });

  it("view=history's today value counts a live session's buffered activity that is not on disk", async () => {
    const handler = createApiHandler({
      liveSessionRegistry: {
        ...makeLiveRegistry(),
        getTodaySessionIds: () => ['live-1', 'live-2'],
      },
      toolCallBuffer: {
        getRecords: () => [makeBufferRecord('live-1', 30), makeBufferRecord('live-2', 30)],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const { res, body } = fakeRes();
    await handler(
      { method: 'GET', url: '/api/concurrency?view=history&days=3' } as IncomingMessage,
      res,
    );
    expect(JSON.parse(body()).dailyPeaks[2].peak).toBe(2);
  });

  it("allTimePeak is never below today's peak when live buffered activity is not on disk", async () => {
    const handler = createApiHandler({
      liveSessionRegistry: {
        ...makeLiveRegistry(),
        getTodaySessionIds: () => ['live-1', 'live-2'],
      },
      toolCallBuffer: {
        getRecords: () => [makeBufferRecord('live-1', 30), makeBufferRecord('live-2', 30)],
      } as unknown as Parameters<typeof createApiHandler>[0]['toolCallBuffer'],
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const { res, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/concurrency' } as IncomingMessage, res);
    const result = JSON.parse(body());
    expect(result.peak).toBe(2);
    expect(result.allTimePeak).toBe(2);
  });

  it('view=history includes a session whose file date predates the window but has in-window activity', async () => {
    const yesterday = midnightToday() - 86_400_000;
    const resumed = {
      sessionId: 'resumed',
      timeline: [{ timestamp: yesterday + 5 * 60_000 }, { timestamp: yesterday + 6 * 60_000 }],
    };
    const loadAllSessions = jest.fn((opts?: { includeModifiedSince?: Date }) =>
      opts?.includeModifiedSince ? [resumed] : [],
    );
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const { res, body } = fakeRes();
    await handler(
      { method: 'GET', url: '/api/concurrency?view=history&days=3' } as IncomingMessage,
      res,
    );
    const { dailyPeaks } = JSON.parse(body());
    const since = new Date(localStartOfDay());
    since.setDate(since.getDate() - 3);
    expect(loadAllSessions).toHaveBeenCalledWith({ since, includeModifiedSince: since });
    expect(dailyPeaks[1].peak).toBe(1);
  });

  it('view=history counts a session split across two files once', async () => {
    const yesterday = midnightToday() - 86_400_000;
    const split = [
      { sessionId: 'split', timeline: [{ timestamp: yesterday + 5 * 60_000 }] },
      { sessionId: 'split', timeline: [{ timestamp: yesterday + 6 * 60_000 }] },
    ];
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => split,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const { res, body } = fakeRes();
    await handler(
      { method: 'GET', url: '/api/concurrency?view=history&days=3' } as IncomingMessage,
      res,
    );
    expect(JSON.parse(body()).dailyPeaks[1].peak).toBe(1);
  });

  async function getConcurrency(
    url: string,
    store: { loadTodaySessions: () => unknown[]; loadAllSessions: () => unknown[] },
  ): Promise<{
    peak: number;
    allTimePeak: number;
    dailyPeaks: Array<{ date: string; peak: number }>;
  }> {
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        ...store,
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const { res, body } = fakeRes();
    await handler({ method: 'GET', url } as IncomingMessage, res);
    return JSON.parse(body());
  }

  it("view=history keeps both files of a split session when another session overlaps only the first file's activity", async () => {
    const yesterday = midnightToday() - 86_400_000;
    const at = (hour: number) => yesterday + hour * 3_600_000;
    const sessions = [
      { sessionId: 'split', timeline: [{ timestamp: at(10) }] },
      { sessionId: 'other', timeline: [{ timestamp: at(10) }] },
      { sessionId: 'split', timeline: [{ timestamp: at(14) }] },
    ];
    const result = await getConcurrency('/api/concurrency?view=history&days=3', {
      loadTodaySessions: () => [],
      loadAllSessions: () => sessions,
    });
    expect(result.dailyPeaks[1].peak).toBe(2);
  });

  it.each([
    ['no sessionId', undefined],
    ['an empty sessionId', ''],
  ])('view=history counts overlapping sessions with %s separately', async (_label, sessionId) => {
    const yesterday = midnightToday() - 86_400_000;
    const sessions = [
      { sessionId, timeline: [{ timestamp: yesterday + 5 * 60_000 }] },
      { sessionId, timeline: [{ timestamp: yesterday + 6 * 60_000 }] },
    ];
    const result = await getConcurrency('/api/concurrency?view=history&days=3', {
      loadTodaySessions: () => [],
      loadAllSessions: () => sessions,
    });
    expect(result.dailyPeaks[1].peak).toBe(2);
  });

  it('allTimePeak counts a session split across two files once', async () => {
    const split = [
      { sessionId: 'split', timeline: makeTimeline(5, 6) },
      { sessionId: 'split', timeline: makeTimeline(7, 8) },
    ];
    const result = await getConcurrency('/api/concurrency', {
      loadTodaySessions: () => [],
      loadAllSessions: () => split,
    });
    expect(result.allTimePeak).toBe(1);
  });

  it("view=history's today value is the Today view's peak even when the disk pass sees a higher one", async () => {
    const result = await getConcurrency('/api/concurrency?view=history&days=3', {
      loadTodaySessions: () => [{ sessionId: 'a', timeline: makeTimeline(5, 10) }],
      loadAllSessions: () => [
        { sessionId: 'a', timeline: makeTimeline(5, 10) },
        { sessionId: 'b', timeline: makeTimeline(5, 10) },
      ],
    });
    expect(result.dailyPeaks[2].peak).toBe(1);
  });

  it("view=history keys each day's dailyPeaks entry by local date, not UTC", async () => {
    const handler = createApiHandler({
      liveSessionRegistry: makeLiveRegistry(),
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency?view=history&days=3' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Last of 3 buckets is today's — its date key must be today's *local*
    // day key, not `dayStart.toISOString().slice(0, 10)` with dayStart
    // advanced via setUTCDate/setUTCHours, which disagrees with
    // localDateKey() for any developer not in UTC.
    expect(result.dailyPeaks[2].date).toBe(localDateKey());
  });

  // Jest gives each test file its own copy of `process.env`, so assigning
  // `process.env.TZ` inside a test never reaches Node's time-zone hook: the
  // zone cannot be pinned from here. Instead, find a DST transition in the
  // host's own zone with the same local-date arithmetic the handler uses. In a
  // zone without DST a local day is always 86_400_000ms, the fixed-ms bug this
  // guards against cannot occur, and the test is skipped.
  //
  // The transition day and the day after must both begin at a real 00:00. In a
  // zone that springs forward at local midnight (America/Havana, Africa/Cairo,
  // Asia/Beirut, Atlantic/Azores), `new Date(y, m, d)` resolves the skipped
  // midnight to 01:00, and the handler's own ranges for the transition day and
  // the day after then overlap by that hour, a separate defect in
  // `computeDailyPeakConcurrency` that no fixture here can pass around. The
  // scan moves on to the same zone's fall-back transition, which still
  // exercises the fixed-ms bug.
  const dstTransitionDay = ((): { start: number; next: number } | null => {
    const startsAtMidnight = (d: Date): boolean => d.getHours() === 0 && d.getMinutes() === 0;
    for (let i = 0; i < 366; i++) {
      const start = new Date(2026, 0, 1 + i);
      const next = new Date(2026, 0, 2 + i);
      if (next.getTime() - start.getTime() === 86_400_000) continue;
      if (startsAtMidnight(start) && startsAtMidnight(next)) {
        return { start: start.getTime(), next: next.getTime() };
      }
    }
    return null;
  })();

  // The DST test below skips silently when the scan finds nothing, which is
  // also what a misspelled `TZ` or a runner without that zone's data produces:
  // Node falls back to UTC. So in CI, where every `TZ` is a canonical IANA
  // name, the process zone must match what `TZ` names (an invalid name makes
  // the explicit formatter throw a RangeError), and under the DST zones CI runs
  // this file in, the scan must find a day. It doesn't run locally, because a
  // valid POSIX-form `TZ` such as `:America/New_York` is honored by Node but
  // rejected by the explicit formatter.
  const CI_DST_ZONES = ['America/New_York', 'Pacific/Auckland', 'America/Havana'];
  const requestedZone = process.env.TZ;
  (requestedZone && process.env.CI ? it : it.skip)('runs under the time zone TZ requests', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(
      new Intl.DateTimeFormat('en', { timeZone: requestedZone }).resolvedOptions().timeZone,
    );
    if (requestedZone && CI_DST_ZONES.includes(requestedZone)) {
      expect(dstTransitionDay).not.toBeNull();
    }
  });

  (dstTransitionDay === null ? it.skip : it)(
    'keys dailyPeaks correctly across a DST transition, where a local day is not 86_400_000ms',
    async () => {
      jest.useFakeTimers();
      try {
        const { start: transitionStart, next: nextStart } = dstTransitionDay as {
          start: number;
          next: number;
        };
        const isShortDay = nextStart - transitionStart < 86_400_000;
        // "Today" = the day after the transition, mid-afternoon, so days=3
        // covers [day before, transition day, day after].
        jest.setSystemTime(new Date(nextStart + 15 * 60 * 60_000));

        // Two overlapping sessions active halfway between the *correct*
        // boundary (nextStart) and the *buggy* one (transitionStart +
        // 86_400_000). On a short (spring-forward) day that instant belongs
        // to the next day; on a long (fall-back) day, to the transition day.
        const naiveEnd = transitionStart + 86_400_000;
        const overlapTs = Math.round((nextStart + naiveEnd) / 2);
        const sessions = [
          { sessionId: 's1', timeline: [{ timestamp: overlapTs }] },
          { sessionId: 's2', timeline: [{ timestamp: overlapTs }] },
        ];

        const handler = createApiHandler({
          liveSessionRegistry: makeLiveRegistry(),
          sessionStore: {
            loadTodaySessions: () => sessions,
            loadAllSessions: () => sessions,
            listSessions: () => [],
            loadSession: () => null,
          } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
        });
        const req = {
          method: 'GET',
          url: '/api/concurrency?view=history&days=3',
        } as IncomingMessage;
        const { res, status, body } = fakeRes();
        await handler(req, res);
        expect(status()).toBe(200);
        const result = JSON.parse(body());
        // 3-day window [day before, transition, day after] → indices [0, 1, 2].
        // The date checks only confirm that layout, since date keying has its
        // own test ("view=history keys each day's dailyPeaks entry by local
        // date"); the peak checks are the regression guard.
        expect(result.dailyPeaks[1].date).toBe(localDateKey(transitionStart));
        expect(result.dailyPeaks[2].date).toBe(localDateKey(nextStart));
        // A naive `dayEndMs = transitionStart + 86_400_000` would attribute
        // this overlap to the wrong one of the two days.
        expect(result.dailyPeaks[1].peak).toBe(isShortDay ? 0 : 2);
        expect(result.dailyPeaks[2].peak).toBe(isShortDay ? 2 : 0);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  // Same host-zone scan as the dailyPeaks DST test above, narrowed to one
  // transition direction: a fall-back day is 25h (100 grid buckets), a
  // spring-forward day 23h (92). Skips when the host zone has no such day.
  const findDstDay = (dayMs: number): { start: number; next: number } | null => {
    const startsAtMidnight = (d: Date): boolean => d.getHours() === 0 && d.getMinutes() === 0;
    for (let i = 0; i < 366; i++) {
      const start = new Date(2026, 0, 1 + i);
      const next = new Date(2026, 0, 2 + i);
      if (next.getTime() - start.getTime() !== dayMs) continue;
      if (startsAtMidnight(start) && startsAtMidnight(next)) {
        return { start: start.getTime(), next: next.getTime() };
      }
    }
    return null;
  };
  const fallBackDay = findDstDay(90_000_000);
  const springForwardDay = findDstDay(82_800_000);

  const fetchConcurrency = async <T>(
    atMs: number,
    timestamps: readonly number[],
    url = '/api/concurrency',
  ): Promise<T> => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date(atMs));
      const sessions = [
        { sessionId: 's1', timeline: timestamps.map((timestamp) => ({ timestamp })) },
        { sessionId: 's2', timeline: timestamps.map((timestamp) => ({ timestamp })) },
      ];
      const handler = createApiHandler({
        liveSessionRegistry: makeLiveRegistry(),
        sessionStore: {
          loadTodaySessions: () => sessions,
          loadAllSessions: () => sessions,
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      const req = { method: 'GET', url } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      return JSON.parse(body());
    } finally {
      jest.useRealTimers();
    }
  };

  interface TodayConcurrency {
    peak: number;
    startTimestamp: number;
    buckets: Array<{ timestamp: number; count: number }>;
  }
  const fetchTodayConcurrency = (atMs: number, timestamps: readonly number[]) =>
    fetchConcurrency<TodayConcurrency>(atMs, timestamps);

  (fallBackDay === null ? it.skip : it)(
    'sizes the Today concurrency grid to 100 buckets on a fall-back day and counts 23:30 activity',
    async () => {
      const { start, next } = fallBackDay as { start: number; next: number };
      const result = await fetchTodayConcurrency(start + 12 * 3_600_000, [next - 30 * 60_000]);
      expect(result.buckets).toHaveLength(100);
      expect(result.startTimestamp).toBe(start);
      expect(result.buckets[99]!.timestamp + 900_000).toBe(next);
      const lateBucket = result.buckets.find((b) => b.timestamp === next - 30 * 60_000)!;
      expect(lateBucket.count).toBe(2);
      expect(result.peak).toBe(2);
    },
  );

  (fallBackDay === null ? it.skip : it)(
    "reports the same peak in History's today bar as the Today view on a fall-back day",
    async () => {
      const { next } = fallBackDay as { start: number; next: number };
      const at = next - 20 * 60_000;
      const overlap = [next - 40 * 60_000];
      const today = await fetchTodayConcurrency(at, overlap);
      const history = await fetchConcurrency<{ dailyPeaks: Array<{ peak: number }> }>(
        at,
        overlap,
        '/api/concurrency?view=history&days=2',
      );
      expect(today.peak).toBe(2);
      expect(history.dailyPeaks[history.dailyPeaks.length - 1]!.peak).toBe(today.peak);
    },
  );

  (springForwardDay === null ? it.skip : it)(
    'sizes the Today concurrency grid to 92 buckets on a spring-forward day',
    async () => {
      const { start, next } = springForwardDay as { start: number; next: number };
      const result = await fetchTodayConcurrency(start + 12 * 3_600_000, [next - 30 * 60_000]);
      expect(result.buckets).toHaveLength(92);
      expect(result.buckets[91]!.timestamp + 900_000).toBe(next);
      expect(result.peak).toBe(2);
    },
  );

  it('counts a session seen only via peekAllBuffers in the current field', async () => {
    const now = Date.now();
    const handler = createApiHandler({
      liveSessionRegistry: {
        getLiveSessions: () => ['owned-by-this-process'],
        getSessionName: () => null,
        getLastActivity: () => now,
      },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'owned-by-other-process', timestamp: now - 1_000 },
        ],
      },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/concurrency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as { current: number };
    expect(result.current).toBe(2);
  });
});

import * as diagnosticsModule from '../../install/diagnostics.js';

const mockedRunDiagnostics = diagnosticsModule.runDiagnostics as jest.MockedFunction<
  typeof diagnosticsModule.runDiagnostics
>;

describe('GET /api/diagnostics', () => {
  it('returns the DiagnosticCheck array from runDiagnostics', async () => {
    const expected = [
      { check: 'Config valid', status: 'ok' as const, detail: 'loaded', fix: undefined },
    ];
    mockedRunDiagnostics.mockResolvedValue(expected);

    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/diagnostics' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);

    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(expected);
  });
});

describe('GET /api/diagnostics secret helpers', () => {
  it('never lets diagnostics run secret helpers, on every request', async () => {
    mockedRunDiagnostics.mockClear();
    mockedRunDiagnostics.mockResolvedValue([]);
    const handler = createApiHandler({});

    for (let i = 0; i < 3; i++) {
      const req = { method: 'GET', url: '/api/diagnostics' } as IncomingMessage;
      const { res } = fakeRes();
      await handler(req, res);
    }

    expect(mockedRunDiagnostics).toHaveBeenCalledTimes(3);
    for (const [opts] of mockedRunDiagnostics.mock.calls) {
      expect(opts).toMatchObject({ resolveSecrets: false });
    }
  });
});

describe('GET /api/diagnostics platform forwarding', () => {
  it("forwards getActivePlatform()'s return value as the platform option to runDiagnostics", async () => {
    mockedRunDiagnostics.mockResolvedValue([]);
    const handler = createApiHandler({ getActivePlatform: () => 'cursor' });
    const req = { method: 'GET', url: '/api/diagnostics' } as IncomingMessage;
    const { res } = fakeRes();
    await handler(req, res);
    expect(mockedRunDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'cursor' }),
    );
  });

  it('passes platform: undefined when getActivePlatform is not provided (no change to existing Claude Code behavior)', async () => {
    mockedRunDiagnostics.mockResolvedValue([]);
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/diagnostics' } as IncomingMessage;
    const { res } = fakeRes();
    await handler(req, res);
    expect(mockedRunDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({ platform: undefined }),
    );
  });
});

describe('api-handler PATCH /api/settings', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeConfigFilePath(initialContent?: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-settings-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'config.json');
    if (initialContent) {
      fs.writeFileSync(filePath, JSON.stringify(initialContent, null, 2));
    }
    return filePath;
  }

  function makePatchRequest(bodyObj: unknown): IncomingMessage {
    const json = JSON.stringify(bodyObj);
    const readable = Readable.from([Buffer.from(json)]);
    const req = readable as unknown as IncomingMessage;
    req.method = 'PATCH';
    req.url = '/api/settings';
    return req;
  }

  it('returns 503 when configFilePath is missing', async () => {
    const handler = createApiHandler({});
    const req = makePatchRequest({ developer: 'x' });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'configFilePath' });
  });

  it('returns 400 invalid_json when the request body is not valid JSON', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const readable = Readable.from([Buffer.from('not valid json')]);
    const req = readable as unknown as IncomingMessage;
    req.method = 'PATCH';
    req.url = '/api/settings';
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({ error: 'invalid_json' });
  });

  it('writes a valid developer field, normalizes it, and sets restartRequired true', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ developer: 'Jane Doe' });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: true });
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    expect(written.developer).toBe('jane_doe');
  });

  it('rejects a non-string developer field', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ developer: 123 });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: ['developer must be a string'],
    });
  });

  it('accepts teamId as a string or null, rejects other types', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });

    const reqOk = makePatchRequest({ teamId: 'team-a' });
    const { res: resOk, status: statusOk } = fakeRes();
    await handler(reqOk, resOk);
    expect(statusOk()).toBe(200);

    const reqNull = makePatchRequest({ teamId: null });
    const { res: resNull, status: statusNull } = fakeRes();
    await handler(reqNull, resNull);
    expect(statusNull()).toBe(200);

    const reqBad = makePatchRequest({ teamId: 42 });
    const { res: resBad, status: statusBad, body: bodyBad } = fakeRes();
    await handler(reqBad, resBad);
    expect(statusBad()).toBe(400);
    expect(JSON.parse(bodyBad())).toEqual({
      error: 'validation_failed',
      errors: ['teamId must be string or null'],
    });
  });

  it.each([
    ['sessionBudgetUsd', 'sessionBudgetUsd must be a positive number or null'],
    ['dailyBudgetUsd', 'dailyBudgetUsd must be a positive number or null'],
    ['weeklyBudgetUsd', 'weeklyBudgetUsd must be a positive number or null'],
  ])(
    'accepts a positive number or null for %s, rejects zero/negative/non-number',
    async (field, errorMsg) => {
      const configFilePath = makeConfigFilePath({});
      const handler = createApiHandler({ configFilePath });

      const reqOk = makePatchRequest({ [field]: 10 });
      const { res: resOk, status: statusOk } = fakeRes();
      await handler(reqOk, resOk);
      expect(statusOk()).toBe(200);

      const reqNull = makePatchRequest({ [field]: null });
      const { res: resNull, status: statusNull } = fakeRes();
      await handler(reqNull, resNull);
      expect(statusNull()).toBe(200);

      const reqZero = makePatchRequest({ [field]: 0 });
      const { res: resZero, status: statusZero, body: bodyZero } = fakeRes();
      await handler(reqZero, resZero);
      expect(statusZero()).toBe(400);
      expect(JSON.parse(bodyZero())).toEqual({ error: 'validation_failed', errors: [errorMsg] });
    },
  );

  it('accepts retainSessionsDays as integer 1-2190 or null, rejects out-of-range/non-integer', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });

    const reqOk = makePatchRequest({ retainSessionsDays: 90 });
    const { res: resOk, status: statusOk } = fakeRes();
    await handler(reqOk, resOk);
    expect(statusOk()).toBe(200);

    const reqMax = makePatchRequest({ retainSessionsDays: 2190 });
    const { res: resMax, status: statusMax } = fakeRes();
    await handler(reqMax, resMax);
    expect(statusMax()).toBe(200);

    const reqNull = makePatchRequest({ retainSessionsDays: null });
    const { res: resNull, status: statusNull } = fakeRes();
    await handler(reqNull, resNull);
    expect(statusNull()).toBe(200);

    const reqTooHigh = makePatchRequest({ retainSessionsDays: 2191 });
    const { res: resTooHigh, status: statusTooHigh, body: bodyTooHigh } = fakeRes();
    await handler(reqTooHigh, resTooHigh);
    expect(statusTooHigh()).toBe(400);
    expect(JSON.parse(bodyTooHigh())).toEqual({
      error: 'validation_failed',
      errors: ['retainSessionsDays must be integer 1-2190 or null'],
    });

    const reqFloat = makePatchRequest({ retainSessionsDays: 1.5 });
    const { res: resFloat, status: statusFloat } = fakeRes();
    await handler(reqFloat, resFloat);
    expect(statusFloat()).toBe(400);
  });

  it('accepts a Slack webhook URL or null for digestWebhookUrl, rejects any other string', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });

    const reqOk = makePatchRequest({ digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X' });
    const { res: resOk, status: statusOk } = fakeRes();
    await handler(reqOk, resOk);
    expect(statusOk()).toBe(200);

    const reqNull = makePatchRequest({ digestWebhookUrl: null });
    const { res: resNull, status: statusNull } = fakeRes();
    await handler(reqNull, resNull);
    expect(statusNull()).toBe(200);

    const reqBad = makePatchRequest({ digestWebhookUrl: 'https://evil.example.com/hook' });
    const { res: resBad, status: statusBad, body: bodyBad } = fakeRes();
    await handler(reqBad, resBad);
    expect(statusBad()).toBe(400);
    expect(JSON.parse(bodyBad())).toEqual({
      error: 'validation_failed',
      errors: [
        'digestWebhookUrl must be a Slack incoming webhook URL (https://hooks.slack.com/...) or null',
      ],
    });
  });

  it('refuses to save a digestWebhookUrl that digestWebhookUrlCommand would shadow', async () => {
    const configFilePath = makeConfigFilePath({
      digestWebhookUrlCommand: ['/usr/bin/vault', 'read', 'slack'],
    });
    const handler = createApiHandler({ configFilePath });

    const req = makePatchRequest({ digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X' });
    const { res, status, body } = fakeRes();
    await handler(req, res);

    expect(status()).toBe(400);
    expect(JSON.parse(body()).errors[0]).toMatch(/^digestWebhookUrlCommand is configured/);
    expect(JSON.parse(fs.readFileSync(configFilePath, 'utf-8'))).not.toHaveProperty(
      'digestWebhookUrl',
    );
  });

  it('sets restartRequired: false when the ONLY changed field is digestWebhookUrl', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: false });
  });

  it('sets restartRequired: true when digestWebhookUrl is changed alongside any other field', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
      teamId: 'team-a',
    });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: true });
  });

  it('ignores a digestSchedule PATCH like any other unknown key', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ digestSchedule: '0 8 * * 2' });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: false });
  });

  it('validates alerts.personal.* fields, merging into any existing personal thresholds', async () => {
    const configFilePath = makeConfigFilePath({
      alerts: { personal: { dailyCostUsd: 5, sessionCostUsd: 1 } },
    });
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({
      alerts: {
        personal: { efficiencyScoreMin: 0.6, stuckLoopCountMax: 3, antiPatternCountMax: 2 },
      },
    });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: true });
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    // Pre-existing dailyCostUsd/sessionCostUsd survive the merge; new fields added.
    expect(written.alerts.personal).toEqual({
      dailyCostUsd: 5,
      sessionCostUsd: 1,
      efficiencyScoreMin: 0.6,
      stuckLoopCountMax: 3,
      antiPatternCountMax: 2,
    });
  });

  it('rejects alerts.personal.efficiencyScoreMin outside 0-1', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ alerts: { personal: { efficiencyScoreMin: 1.5 } } });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: ['alerts.personal.efficiencyScoreMin must be 0-1'],
    });
  });

  it('rejects a negative alerts.personal.stuckLoopCountMax', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ alerts: { personal: { stuckLoopCountMax: -1 } } });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: ['alerts.personal.stuckLoopCountMax must be a non-negative integer'],
    });
  });

  it('rejects a negative alerts.personal.antiPatternCountMax', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ alerts: { personal: { antiPatternCountMax: -5 } } });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: ['alerts.personal.antiPatternCountMax must be a non-negative integer'],
    });
  });

  it('rejects a negative alerts.personal.dailyCostUsd and sessionCostUsd', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({
      alerts: { personal: { dailyCostUsd: -1, sessionCostUsd: -2 } },
    });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: [
        'alerts.personal.dailyCostUsd must be a non-negative number',
        'alerts.personal.sessionCostUsd must be a non-negative number',
      ],
    });
  });

  it('accumulates multiple validation errors across unrelated fields in one response', async () => {
    const configFilePath = makeConfigFilePath({});
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ developer: 123, teamId: 42, retainSessionsDays: 0 });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'validation_failed',
      errors: [
        'developer must be a string',
        'teamId must be string or null',
        'retainSessionsDays must be integer 1-2190 or null',
      ],
    });
  });

  it('does not write to disk at all when validation fails', async () => {
    const configFilePath = makeConfigFilePath({ developer: 'original' });
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ developer: 999 });
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    expect(written.developer).toBe('original');
  });

  it('starts fresh (empty existing object) when the config file does not exist yet', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-settings-test-'));
    tmpDirs.push(dir);
    const configFilePath = path.join(dir, 'does-not-exist-yet.json');
    const handler = createApiHandler({ configFilePath });
    const req = makePatchRequest({ teamId: 'team-a' });
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ ok: true, restartRequired: true });
    const written = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
    expect(written).toEqual({ teamId: 'team-a' });
  });
});

describe('api-handler GET /api/settings', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeConfigFile(content?: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-get-settings-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'config.json');
    if (content) fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
    return filePath;
  }

  function fakeStartupConfig(): Parameters<typeof createApiHandler>[0]['config'] {
    return {
      developer: 'startup-dev',
      teamId: 'startup-team',
      sessionBudgetUsd: 10,
      dailyBudgetUsd: 50,
      weeklyBudgetUsd: 200,
      retainSessionsDays: 30,
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/STARTUP',
      digestSchedule: '0 9 * * 1',
      personalAlertThresholds: {
        dailyCostUsd: 2,
        sessionCostUsd: 0.5,
        efficiencyScoreMin: 0.5,
        stuckLoopCountMax: 5,
        antiPatternCountMax: 3,
      },
      accountId: '12345',
      appName: 'preflight-test',
      mode: 'local',
      storagePath: '/tmp/does-not-matter',
      highSecurity: false,
      licenseKey: 'NRAK-ABCDEFGHIJKLMNOP1234',
      secretSources: { licenseKey: 'file', nrApiKey: 'unset', digestWebhookUrl: 'file' },
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'NRAK-ABCDEFGHIJKLMNOP1234', accountId: '12345' },
          eventTypes: ['*'],
        },
      ],
    } as unknown as Parameters<typeof createApiHandler>[0]['config'];
  }

  async function getSettings(
    config: Parameters<typeof createApiHandler>[0]['config'],
    configFilePath: string,
  ): Promise<Record<string, unknown>> {
    const handler = createApiHandler({ config, configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    return JSON.parse(body()) as Record<string, unknown>;
  }

  it('reports the resolved tiers without their license keys', async () => {
    const result = await getSettings(fakeStartupConfig(), makeConfigFile({}));

    expect(result.primaryTier).toBe('personal');
    expect(result.tiers).toEqual([
      {
        name: 'personal',
        type: 'nr',
        accountId: '12345',
        region: 'us',
        primary: true,
        metrics: true,
        eventTypes: ['*'],
      },
    ]);
  });

  it('reports the file as the webhook source when nothing overrides it', async () => {
    const configFilePath = makeConfigFile({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/FILE',
    });

    const result = await getSettings(fakeStartupConfig(), configFilePath);

    expect(result.digestWebhookUrl).toBe('https://hooks.slack.com/services/T/B/FILE');
    expect(result.digestWebhookUrlSource).toBe('file');
  });

  it.each(['env', 'command'] as const)(
    'reports %s as the source and keeps its value out of the response when it overrides the file',
    async (source) => {
      const OVERRIDE = 'https://hooks.slack.com/services/T/B/OVERRIDE';
      const config = {
        ...fakeStartupConfig(),
        digestWebhookUrl: OVERRIDE,
        secretSources: { licenseKey: 'file', nrApiKey: 'unset', digestWebhookUrl: source },
      } as unknown as Parameters<typeof createApiHandler>[0]['config'];
      const configFilePath = makeConfigFile({
        digestWebhookUrl: 'https://hooks.slack.com/services/T/B/FILE',
      });

      const result = await getSettings(config, configFilePath);

      expect(result.digestWebhookUrlSource).toBe(source);
      expect(result.digestWebhookUrl).toBe('https://hooks.slack.com/services/T/B/FILE');
      expect(JSON.stringify(result)).not.toContain(OVERRIDE);
    },
  );

  it('does not fall back to the override value when the file has no URL', async () => {
    const OVERRIDE = 'https://hooks.slack.com/services/T/B/OVERRIDE';
    const config = {
      ...fakeStartupConfig(),
      digestWebhookUrl: OVERRIDE,
      secretSources: { licenseKey: 'file', nrApiKey: 'unset', digestWebhookUrl: 'env' },
    } as unknown as Parameters<typeof createApiHandler>[0]['config'];

    const result = await getSettings(config, makeConfigFile({}));

    expect(result.digestWebhookUrl).toBeNull();
    expect(result.digestWebhookUrlSource).toBe('env');
    expect(JSON.stringify(result)).not.toContain(OVERRIDE);
  });

  describe('with a config loaded from disk', () => {
    const FILE_URL = 'https://hooks.slack.com/services/T/B/FILE';
    let savedEnv: string | undefined;

    beforeEach(() => {
      savedEnv = process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL;
      delete process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL;
    });

    afterEach(() => {
      if (savedEnv === undefined) delete process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL;
      else process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL = savedEnv;
    });

    function loadFrom(content: Record<string, unknown>) {
      const configFilePath = makeConfigFile({ mode: 'local', ...content });
      return { configFilePath, config: loadMcpConfig({ config: configFilePath }) };
    }

    it('reports a failing command, not the file, when the command outranks the file URL', async () => {
      const { config, configFilePath } = loadFrom({
        digestWebhookUrl: FILE_URL,
        digestWebhookUrlCommand: ['/usr/bin/false'],
      });

      const result = await getSettings(config, configFilePath);

      expect(result.digestWebhookUrlSource).toBe('command');
    });

    it('reports a command added to the file after startup', async () => {
      const { config, configFilePath } = loadFrom({ digestWebhookUrl: FILE_URL });
      fs.writeFileSync(
        configFilePath,
        JSON.stringify({
          mode: 'local',
          digestWebhookUrl: FILE_URL,
          digestWebhookUrlCommand: ['/usr/bin/false'],
        }),
      );

      const result = await getSettings(config, configFilePath);

      expect(result.digestWebhookUrlSource).toBe('command');
    });

    it('reports unset after the URL is cleared from the file', async () => {
      const { config, configFilePath } = loadFrom({ digestWebhookUrl: FILE_URL });
      fs.writeFileSync(configFilePath, JSON.stringify({ mode: 'local' }));

      const result = await getSettings(config, configFilePath);

      expect(result.digestWebhookUrl).toBeNull();
      expect(result.digestWebhookUrlSource).toBe('unset');
    });
  });

  it('returns 503 when config is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'config' });
  });

  it('falls back to startup config values when no config file exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-get-settings-test-'));
    tmpDirs.push(dir);
    const configFilePath = path.join(dir, 'does-not-exist.json');
    const handler = createApiHandler({ config: fakeStartupConfig(), configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.developer).toBe('startup-dev');
    expect(result.teamId).toBe('startup-team');
    expect(result.sessionBudgetUsd).toBe(10);
    expect(result.dailyBudgetUsd).toBe(50);
    expect(result.weeklyBudgetUsd).toBe(200);
    expect(result.retainSessionsDays).toBe(30);
    expect(result.digestWebhookUrl).toBeNull();
    expect(result.digestWebhookUrlSource).toBe('unset');
    expect(result).not.toHaveProperty('digestSchedule');
    expect(result.alerts.personal).toEqual({
      dailyCostUsd: 2,
      sessionCostUsd: 0.5,
      efficiencyScoreMin: 0.5,
      stuckLoopCountMax: 5,
      antiPatternCountMax: 3,
    });
  });

  it('prefers disk values over startup config for every editable field, per-field', async () => {
    const configFilePath = makeConfigFile({
      developer: 'disk-dev',
      teamId: 'disk-team',
      sessionBudgetUsd: 99,
      dailyBudgetUsd: 999,
      weeklyBudgetUsd: 9999,
      retainSessionsDays: 7,
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/DISK',
      digestSchedule: '0 8 * * 2',
      alerts: {
        personal: {
          dailyCostUsd: 1,
          sessionCostUsd: 0.1,
          efficiencyScoreMin: 0.9,
          stuckLoopCountMax: 1,
          antiPatternCountMax: 1,
        },
      },
    });
    const handler = createApiHandler({ config: fakeStartupConfig(), configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.developer).toBe('disk-dev');
    expect(result.teamId).toBe('disk-team');
    expect(result.sessionBudgetUsd).toBe(99);
    expect(result.dailyBudgetUsd).toBe(999);
    expect(result.weeklyBudgetUsd).toBe(9999);
    expect(result.retainSessionsDays).toBe(7);
    expect(result.digestWebhookUrl).toBe('https://hooks.slack.com/services/T/B/DISK');
    expect(result).not.toHaveProperty('digestSchedule');
    expect(result.alerts.personal).toEqual({
      dailyCostUsd: 1,
      sessionCostUsd: 0.1,
      efficiencyScoreMin: 0.9,
      stuckLoopCountMax: 1,
      antiPatternCountMax: 1,
    });
  });

  it('falls back to startup defaults when the disk config file has invalid JSON', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-get-settings-test-'));
    tmpDirs.push(dir);
    const configFilePath = path.join(dir, 'config.json');
    fs.writeFileSync(configFilePath, 'not valid json{{{');
    const handler = createApiHandler({ config: fakeStartupConfig(), configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.developer).toBe('startup-dev');
  });

  it('masks licenseKey to a "••••" + last-4 suffix, and reports read-only fields verbatim', async () => {
    const configFilePath = makeConfigFile({});
    const handler = createApiHandler({ config: fakeStartupConfig(), configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.licenseKey).toBe('••••1234');
    expect(result.accountId).toBe('12345');
    expect(result.appName).toBe('preflight-test');
    expect(result.mode).toBe('local');
    expect(result.storagePath).toBe('/tmp/does-not-matter');
    expect(result.highSecurity).toBe(false);
  });

  it('returns licenseKey: null when no license key is configured', async () => {
    const configFilePath = makeConfigFile({});
    const config = { ...fakeStartupConfig(), licenseKey: undefined } as unknown as Parameters<
      typeof createApiHandler
    >[0]['config'];
    const handler = createApiHandler({ config, configFilePath });
    const req = { method: 'GET', url: '/api/settings' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body()).licenseKey).toBeNull();
  });
});

describe('api-handler GET /api/digest/preview', () => {
  const tmpDirs: string[] = [];
  const originalFetch = global.fetch;

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    global.fetch = originalFetch;
  });

  const fixtureSummary = {
    week: '2026-W29',
    totalCostUsd: 12.5,
    avgEfficiencyScore: 0.8,
    sessionCount: 4,
    antiPatternCounts: { loop: 2 },
  };

  function fakeGenerator(summary: unknown) {
    return {
      generate: () => summary,
      loadRecentWeeks: () => [],
    } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'];
  }

  function makeConfigFile(content: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-digest-preview-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'config.json');
    fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
    return filePath;
  }

  it('returns 503 when weeklySummaryGenerator is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/digest/preview' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'digest' });
  });

  it('returns the digest content with no webhook configured and makes no outbound request', async () => {
    const fetchMock = jest.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const handler = createApiHandler({ weeklySummaryGenerator: fakeGenerator(fixtureSummary) });
    const req = { method: 'GET', url: '/api/digest/preview' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const inner = JSON.parse(JSON.parse(body()).content[0].text);
    expect(inner.week).toMatch(/^\d{4}-W\d{2}$/);
    expect(inner.text).toContain('Total Cost: $12.5000');
    expect(inner.blocks[0].type).toBe('header');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the same Block Kit payload that the send route posts for the same summary', async () => {
    const configFilePath = makeConfigFile({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    const fetchMock = jest.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const handler = createApiHandler({
      configFilePath,
      weeklySummaryGenerator: fakeGenerator(fixtureSummary),
    });

    const previewRes = fakeRes();
    await handler({ method: 'GET', url: '/api/digest/preview' } as IncomingMessage, previewRes.res);
    const previewInner = JSON.parse(JSON.parse(previewRes.body()).content[0].text);
    expect(fetchMock).not.toHaveBeenCalled();

    const sendRes = fakeRes();
    await handler({ method: 'POST', url: '/api/digest/send' } as IncomingMessage, sendRes.res);
    expect(sendRes.status()).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(previewInner.blocks).toEqual(sent.blocks);
  });

  it('writes no weekly summary file on preview and writes one on send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-digest-persist-test-'));
    tmpDirs.push(dir);
    const generator = new WeeklySummaryGenerator({
      storagePath: dir,
      sessionStore: new SessionStore({ storagePath: dir }),
    });
    const summariesDir = path.join(dir, 'weekly_summaries');
    const configFilePath = makeConfigFile({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    global.fetch = jest.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;
    const handler = createApiHandler({ configFilePath, weeklySummaryGenerator: generator });

    await handler({ method: 'GET', url: '/api/digest/preview' } as IncomingMessage, fakeRes().res);
    expect(fs.existsSync(summariesDir)).toBe(false);

    await handler({ method: 'POST', url: '/api/digest/send' } as IncomingMessage, fakeRes().res);
    expect(fs.readdirSync(summariesDir)).toEqual([`${getIsoWeekId(new Date())}.json`]);
  });
});

describe('api-handler POST /api/digest/send', () => {
  const tmpDirs: string[] = [];
  const originalFetch = global.fetch;

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    global.fetch = originalFetch;
  });

  function makeConfigFile(content: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-digest-send-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'config.json');
    fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
    return filePath;
  }

  it('returns 503 when weeklySummaryGenerator is missing', async () => {
    const configFilePath = makeConfigFile({});
    const handler = createApiHandler({ configFilePath });
    const req = { method: 'POST', url: '/api/digest/send' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'digest' });
  });

  it('returns 503 when configFilePath is missing', async () => {
    const handler = createApiHandler({
      weeklySummaryGenerator: {
        generate: () => ({}),
        loadRecentWeeks: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'POST', url: '/api/digest/send' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'digest' });
  });

  it('returns the "no webhook configured" content payload when digestWebhookUrl is unset', async () => {
    const configFilePath = makeConfigFile({});
    const handler = createApiHandler({
      configFilePath,
      weeklySummaryGenerator: {
        generate: () => ({}),
        loadRecentWeeks: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'POST', url: '/api/digest/send' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const inner = JSON.parse(result.content[0].text);
    expect(inner.error).toBe('No webhook URL configured. Call nr_observe_subscribe_digest first.');
  });

  it('sends the digest and returns ok:true when a webhook URL is configured and the send succeeds', async () => {
    const configFilePath = makeConfigFile({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    const fakeSummary = {
      week: '2026-W29',
      totalCostUsd: 12.5,
      avgEfficiencyScore: 0.8,
      sessionCount: 4,
      antiPatternCounts: {},
    };
    global.fetch = jest.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;
    const handler = createApiHandler({
      configFilePath,
      // fakeSummary only carries the fields this test asserts on; safe
      // because handleSendDigest just forwards generate()'s return value.
      weeklySummaryGenerator: {
        generate: () => fakeSummary,
        loadRecentWeeks: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'POST', url: '/api/digest/send' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const inner = JSON.parse(result.content[0].text);
    expect(inner.ok).toBe(true);
    expect(inner.message).toBe('Digest sent successfully.');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns a "Failed to send digest" content payload when the webhook POST fails', async () => {
    const configFilePath = makeConfigFile({
      digestWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    const fakeSummary = {
      week: '2026-W29',
      totalCostUsd: 12.5,
      avgEfficiencyScore: 0.8,
      sessionCount: 4,
      antiPatternCounts: {},
    };
    global.fetch = jest.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const handler = createApiHandler({
      configFilePath,
      // fakeSummary only carries the fields this test asserts on; safe
      // because handleSendDigest just forwards generate()'s return value.
      weeklySummaryGenerator: {
        generate: () => fakeSummary,
        loadRecentWeeks: () => [],
      } as unknown as Parameters<typeof createApiHandler>[0]['weeklySummaryGenerator'],
    });
    const req = { method: 'POST', url: '/api/digest/send' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const inner = JSON.parse(result.content[0].text);
    expect(inner.error).toMatch(/^Failed to send digest:/);
  });
});

describe('api-handler GET /api/cache-health', () => {
  it('returns 503 when costTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/cache-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'costTracker' });
  });

  it('reports no_cache_activity when cacheHitRate is null', async () => {
    const handler = createApiHandler({
      costTracker: {
        getMetrics: () => ({ cacheHitRate: null }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cache-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.status).toBe('no_cache_activity');
    expect(result.cache_hit_rate_pct).toBeNull();
    expect(result.week_over_week_delta_pts).toBeNull();
  });

  it.each([
    [0.75, 'excellent'],
    [0.45, 'can_improve'],
    [0.1, 'needs_attention'],
  ])('classifies cacheHitRate=%p as status=%p', async (rate, expectedStatus) => {
    const handler = createApiHandler({
      costTracker: {
        getMetrics: () => ({
          cacheHitRate: rate,
          totalCacheReadTokens: 1000,
          totalCacheCreationTokens: 200,
          totalThinkingTokens: 0,
          totalCacheSavingsUsd: 0.5,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cache-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.status).toBe(expectedStatus);
    expect(result.cache_hit_rate_pct).toBe(Math.round(rate * 100));
    expect(result.total_cache_read_tokens).toBe(1000);
    expect(result.total_cache_creation_tokens).toBe(200);
    expect(result.total_savings_usd).toBe(0.5);
  });

  it('computes week_over_week_delta_pts against the today-scoped aggregate rate, excluding the current ISO week', async () => {
    const currentWeek = getIsoWeekId(new Date());
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const startMs = startOfDay.getTime();

    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'live-1', sessionStartTime: startMs + 5_000 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker: {
        // Lifetime cacheHitRate (0.99) deliberately disagrees with the
        // today-scoped totals below (which resolve to a 50% hit rate) —
        // the delta must be computed from the latter, matching the
        // aggregate's headline rate, not CostTracker's lifetime rate.
        getMetrics: () => ({
          cacheHitRate: 0.99,
          totalCacheReadTokens: 500,
          totalCacheCreationTokens: 0,
          totalThinkingTokens: 0,
          totalInputTokens: 500,
          totalCacheSavingsUsd: 0,
        }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
      trendAnalyzer: {
        computeTrends: () => ({
          weeklyCacheHitRateTrend: [
            { week: '2026-W01', value: 0.3 },
            { week: currentWeek, value: 0.99 }, // must be filtered out — it's "this week"
          ],
        }),
      },
    });
    const req = { method: 'GET', url: '/api/cache-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // today-scoped cacheHitRatePct = 500 / (500 + 500) = 50, lastWeekEntry
    // (after excluding currentWeek) = 0.3 → 30, delta = 20.
    expect(result.week_over_week_delta_pts).toBe(20);
  });

  it('returns week_over_week_delta_pts: null when there is no trend data', async () => {
    const handler = createApiHandler({
      costTracker: {
        getMetrics: () => ({ cacheHitRate: 0.5 }),
      } as unknown as Parameters<typeof createApiHandler>[0]['costTracker'],
    });
    const req = { method: 'GET', url: '/api/cache-health' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body()).week_over_week_delta_pts).toBeNull();
  });
});

describe('api-handler GET /api/quality-proxy', () => {
  it('returns 503 when qualityProxyTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'qualityProxyTracker' });
  });

  it('returns just this process live counts (as derived rates) when no persisted-today sessions exist', async () => {
    const tracker = new QualityProxyTracker();
    const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
      id: `id-${Math.random()}`,
      sessionId: 'live1',
      toolName: 'Edit',
      toolUseId: `tu-${Math.random()}`,
      timestamp: 1,
      durationMs: 1,
      success: true,
      ...overrides,
    });
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/a.ts', success: true }));
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/b.ts', success: false }));
    const handler = createApiHandler({ qualityProxyTracker: tracker });
    const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.totalSignals).toBe(2);
    expect(parsed.diffApplyRate).toBeCloseTo(0.5);
    // qualityByTurnBucket/degradationDetected/events come straight from the
    // live tracker's own getMetrics(), unchanged by aggregation.
    expect(parsed.qualityByTurnBucket).toEqual(tracker.getMetrics().qualityByTurnBucket);
    expect(parsed.degradationDetected).toBe(false);
  });

  it('combines this process live counts with every other persisted-today session, excluding its own already-persisted entry', async () => {
    const tracker = new QualityProxyTracker();
    const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
      id: `id-${Math.random()}`,
      sessionId: 'sess-own',
      toolName: 'Edit',
      toolUseId: `tu-${Math.random()}`,
      timestamp: 1,
      durationMs: 1,
      success: true,
      ...overrides,
    });
    // Live, not-yet-persisted: 1 applied / 1 failed = 50% apply rate.
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/a.ts', success: true }));
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/c.ts', success: false }));
    const ownRawCounts = tracker.getRawCounts();
    const persistedToday = [
      {
        // Same session as the live tracker above — must NOT be double
        // counted on top of the live counts.
        sessionId: 'sess-own',
        qualityProxy: ownRawCounts,
      },
      {
        sessionId: 'sess-other',
        qualityProxy: {
          totalSignals: 8,
          diffApplyCleanCount: 8,
          diffFailCount: 0,
          testPassCount: 0,
          testFailCount: 0,
          backtrackCount: 0,
          selfCorrectionCount: 0,
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      qualityProxyTracker: tracker,
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'sess-own' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // Own live (1 applied / 1 failed) is not double-counted with its own
    // persisted entry (identical) — only sess-other's 8 applies are added on
    // top: 1 (live applied) + 8 (other) = 9 applied, 1 failed => 10 total,
    // diffApplyRate = 9/10 = 0.9. A naive average of 50% and 100% would give
    // 75%, which is wrong.
    expect(parsed.totalSignals).toBe(10);
    expect(parsed.diffApplyRate).toBeCloseTo(0.9);
  });

  it('does not double-count a session this --local process already holds live (persisted copy of a drained session)', async () => {
    const tracker = new QualityProxyTracker();
    const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
      id: `id-${Math.random()}`,
      sessionId: 'sess-live',
      toolName: 'Edit',
      toolUseId: `tu-${Math.random()}`,
      timestamp: Date.now(),
      durationMs: 1,
      success: true,
      ...overrides,
    });
    // Live, already reflected via the --local process's drain of sess-live:
    // 1 applied / 1 failed = 50% apply rate.
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/a.ts', success: true }));
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/c.ts', success: false }));
    const liveRawCounts = tracker.getRawCounts();
    const persistedToday = [
      {
        // sess-live's activity is already in the live tracker above (this
        // --local process drained it) — must NOT be added again, even
        // though its sessionId differs from the server's synthetic own id.
        sessionId: 'sess-live',
        qualityProxy: liveRawCounts,
      },
      {
        sessionId: 'sess-other',
        qualityProxy: {
          totalSignals: 8,
          diffApplyCleanCount: 8,
          diffFailCount: 0,
          testPassCount: 0,
          testFailCount: 0,
          backtrackCount: 0,
          selfCorrectionCount: 0,
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      qualityProxyTracker: tracker,
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'local-1790000000000' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
        getTodaySessionIds: () => ['sess-live'],
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // sess-live's persisted counts (identical to the live counts above) must
    // not be added again — only sess-other's 8 applies are: 1 (live applied)
    // + 8 (other) = 9 applied, 1 failed => 10 total, diffApplyRate = 9/10 = 0.9.
    expect(parsed.totalSignals).toBe(10);
    expect(parsed.diffApplyRate).toBeCloseTo(0.9);
  });

  it('ignores persisted-today sessions with no qualityProxy field (legacy files)', async () => {
    const tracker = new QualityProxyTracker();
    const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
      id: `id-${Math.random()}`,
      sessionId: 'live1',
      toolName: 'Edit',
      toolUseId: `tu-${Math.random()}`,
      timestamp: 1,
      durationMs: 1,
      success: true,
      ...overrides,
    });
    tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/a.ts', success: true }));
    const persistedToday = [{ sessionId: 'sess-legacy' }] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      qualityProxyTracker: tracker,
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.totalSignals).toBe(1);
    expect(parsed.diffApplyRate).toBe(1);
  });

  it("day-filters this process's own live signals to today, excluding a stale signal recorded on a prior day", async () => {
    jest.useFakeTimers();
    try {
      const tracker = new QualityProxyTracker();
      const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
        id: `id-${Math.random()}`,
        sessionId: 'live1',
        toolName: 'Edit',
        toolUseId: `tu-${Math.random()}`,
        timestamp: Date.now(),
        durationMs: 1,
        success: true,
        ...overrides,
      });

      // Yesterday: a failed diff. QualityEvent.timestamp is stamped from
      // Date.now() at record time (not from the ToolCallRecord itself), so
      // this must be recorded under yesterday's mocked system time to land
      // outside today's window.
      jest.setSystemTime(new Date(2026, 5, 14, 23, 0, 0));
      tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/stale.ts', success: false }));

      // Today: a clean diff — this is the only signal that should count.
      jest.setSystemTime(new Date(2026, 5, 15, 8, 0, 0));
      tracker.recordToolCall(record({ toolName: 'Edit', filePath: '/fresh.ts', success: true }));

      const handler = createApiHandler({ qualityProxyTracker: tracker });
      const req = { method: 'GET', url: '/api/quality-proxy' } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      const parsed = JSON.parse(body());
      // Only today's signal counts toward the top-level totals/rates —
      // yesterday's failed diff must not drag diffApplyRate down. Before the
      // fix, GET /api/quality-proxy used tracker.getRawCounts() unfiltered,
      // which would have included both signals (totalSignals: 2,
      // diffApplyRate: 0.5).
      expect(parsed.totalSignals).toBe(1);
      expect(parsed.diffApplyRate).toBe(1);
      // events/qualityByTurnBucket still reflect the tracker's whole
      // lifetime — inherently within-session signals with no persisted
      // cross-session equivalent, unaffected by the day filter above.
      expect(parsed.events).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('api-handler GET /api/tool-selection-score', () => {
  it('returns 503 when toolSelectionScorer is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'toolSelectionScorer' });
  });

  it('scores only this process live records when nothing else is wired in (no cross-process, no persisted)', async () => {
    const now = Date.now();
    const ownRecords = [
      {
        id: 'o1',
        sessionId: 'sess-own',
        toolName: 'Read',
        toolUseId: 'o1',
        timestamp: now,
        durationMs: 5,
        success: true,
        filePath: '/a.ts',
      },
      {
        id: 'o2',
        sessionId: 'sess-own',
        toolName: 'Read',
        toolUseId: 'o2',
        timestamp: now,
        durationMs: 5,
        success: true,
        filePath: '/b.ts',
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['toolCallBuffer']>['getRecords']
    >;
    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      toolCallBuffer: { getRecords: () => ownRecords },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({
      score: 1,
      totalCalls: 2,
      penalizedCalls: 0,
      penalties: [],
      worstOffenders: [],
      redundantReadCount: 0,
      repeatedFailureCount: 0,
      unusedOutputCount: 0,
    });
  });

  it('returns the trivial empty result when nothing is wired in at all', async () => {
    const handler = createApiHandler({ toolSelectionScorer: new ToolSelectionScorer() });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({
      score: 1,
      totalCalls: 0,
      penalizedCalls: 0,
      penalties: [],
      worstOffenders: [],
      redundantReadCount: 0,
      repeatedFailureCount: 0,
      unusedOutputCount: 0,
    });
  });

  it('blends another process live activity (via peekAllBuffers pairing) into the score', async () => {
    const now = Date.now();
    // Three reads of the same file from a DIFFERENT process's live session —
    // the 3rd read (index 2, 0-based) is the first one past the "one
    // re-read is normal" allowance, so it's the one penalized.
    const peekedEvents = [
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'x1',
        sessionId: 'sess-other',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'x1',
        sessionId: 'sess-other',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: now + 1,
        toolUseId: 'x2',
        sessionId: 'sess-other',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: now + 1,
        toolUseId: 'x2',
        sessionId: 'sess-other',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: now + 2,
        toolUseId: 'x3',
        sessionId: 'sess-other',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: now + 2,
        toolUseId: 'x3',
        sessionId: 'sess-other',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['localStore']>['peekAllBuffers']
    >;
    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      localStore: { peekAllBuffers: () => peekedEvents },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.totalCalls).toBe(3);
    expect(parsed.redundantReadCount).toBe(1);
    expect(parsed.penalizedCalls).toBe(1);
    // 3 calls is below the 15-call reference session size, so normalization
    // is a no-op here (it only dilutes penalties in sessions ABOVE the
    // reference size — see tool-selection-scorer.ts's normalizePenalty()).
    expect(parsed.score).toBe(0.97); // 1 - (1 * DEFAULT_REDUNDANT_READ_PENALTY of 0.03)
  });

  it('excludes cross-process buffer events from before today', async () => {
    const beforeToday = localStartOfDay(Date.now()) - 60_000;
    const peekedEvents = [
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: beforeToday,
        toolUseId: 'y1',
        sessionId: 'sess-other',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: beforeToday,
        toolUseId: 'y1',
        sessionId: 'sess-other',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['localStore']>['peekAllBuffers']
    >;
    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      localStore: { peekAllBuffers: () => peekedEvents },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).totalCalls).toBe(0);
  });

  it('excludes this own live session id from cross-process reconstruction (no double count)', async () => {
    const now = Date.now();
    const peekedEvents = [
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'z1',
        sessionId: 'sess-own',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'z1',
        sessionId: 'sess-own',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['localStore']>['peekAllBuffers']
    >;
    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      localStore: { peekAllBuffers: () => peekedEvents },
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'sess-own' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, body } = fakeRes();
    await handler(req, res);
    expect(JSON.parse(body()).totalCalls).toBe(0);
  });

  it('blends a persisted today session summary into the combined score', async () => {
    const persistedToday = [
      {
        // Real FullSessionSummary rows always carry a sessionId; give this
        // fixture a distinct one so it isn't coincidentally treated as the
        // (unset, i.e. undefined) live session in this test.
        sessionId: 'sess-other-persisted',
        toolSelectionMetrics: {
          score: 0.5,
          totalCalls: 5,
          penalizedCalls: 3,
          redundantReadCount: 0,
          repeatedFailureCount: 3,
          unusedOutputCount: 0,
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // Combining {score:1, totalCalls:0, ...} (live, empty) with the persisted
    // summary above: repeatedFailureCount=3 * DEFAULT_REPEATED_FAILURE_PENALTY
    // of 0.08 = 0.24 raw penalty. 5 calls is below the 15-call reference
    // session size, so normalization is a no-op -> score = 1 - 0.24 = 0.76.
    expect(parsed.totalCalls).toBe(5);
    expect(parsed.penalizedCalls).toBe(3);
    expect(parsed.repeatedFailureCount).toBe(3);
    expect(parsed.score).toBe(0.76);
  });

  it('does not double-count this own live session when its own in-progress checkpoint is also persisted today', async () => {
    // index.ts's periodic 30s checkpoint writes THIS process's own
    // in-progress session to disk (outcome: 'in progress') with a
    // toolSelectionMetrics summary computed from the exact same in-memory
    // tool calls toolCallBuffer.getRecords() also exposes.
    // loadTodaySessions() returns that checkpoint with no exclusion, so
    // without a guard the route would sum the own session's contribution
    // twice: once via ownRecords -> liveMetrics, and again via its own
    // persisted checkpoint inside persistedSummaries.
    const now = Date.now();
    const ownSessionId = 'sess-own';
    // 3 reads of the same file: the 3rd is the first past the "one re-read
    // is normal" allowance, so it draws exactly one redundant-read penalty —
    // enough to make a doubled penalty (2x) diverge in score from the
    // correct single application.
    const ownRecords = [
      {
        id: 'r1',
        sessionId: ownSessionId,
        toolName: 'Read',
        toolUseId: 'r1',
        timestamp: now,
        durationMs: 5,
        success: true,
        filePath: '/dup.ts',
      },
      {
        id: 'r2',
        sessionId: ownSessionId,
        toolName: 'Read',
        toolUseId: 'r2',
        timestamp: now + 1,
        durationMs: 5,
        success: true,
        filePath: '/dup.ts',
      },
      {
        id: 'r3',
        sessionId: ownSessionId,
        toolName: 'Read',
        toolUseId: 'r3',
        timestamp: now + 2,
        durationMs: 5,
        success: true,
        filePath: '/dup.ts',
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['toolCallBuffer']>['getRecords']
    >;

    // Score the own records once with a real scorer, exactly as the
    // periodic checkpoint (buildSessionSummary in session-store.ts) would
    // have when it persisted this same session's in-progress state today.
    const scorer = new ToolSelectionScorer();
    const expectedOwnMetrics = scorer.scoreSession(
      ownRecords as unknown as Parameters<typeof scorer.scoreSession>[0],
    );
    const expectedOwnSummary = toToolSelectionSummary(expectedOwnMetrics);
    // Sanity: this fixture must actually exercise a penalty, or a doubling
    // bug wouldn't move the score and the test would pass vacuously.
    expect(expectedOwnSummary.redundantReadCount).toBe(1);
    expect(expectedOwnSummary.totalCalls).toBe(3);

    const persistedToday = [
      {
        sessionId: ownSessionId,
        toolSelectionMetrics: expectedOwnSummary,
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;

    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      toolCallBuffer: { getRecords: () => ownRecords },
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: ownSessionId }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());

    // The own session's 3 calls must be counted exactly once, not twice
    // (6) via the undeduplicated own-checkpoint-in-persistedSummaries path.
    expect(parsed.totalCalls).toBe(expectedOwnSummary.totalCalls);
    expect(parsed.penalizedCalls).toBe(expectedOwnSummary.penalizedCalls);
    expect(parsed.redundantReadCount).toBe(expectedOwnSummary.redundantReadCount);
    expect(parsed.repeatedFailureCount).toBe(expectedOwnSummary.repeatedFailureCount);
    expect(parsed.unusedOutputCount).toBe(expectedOwnSummary.unusedOutputCount);
    // Score must match the single (correct) application of penalties, not
    // the deflated score a doubled penalty would produce.
    expect(parsed.score).toBe(expectedOwnSummary.score);
  });

  it('does not double-count a session this --local process already holds live (persisted copy of a drained session)', async () => {
    const now = Date.now();
    // Cross-process peeked buffer path: sess-live is a session this --local
    // process already drained into its own trackers, so its raw peeked
    // events must not be reconstructed a second time here.
    const peekedEvents = [
      {
        mode: 'pre',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'p1',
        sessionId: 'sess-live',
        toolInput: { file_path: '/g.ts' },
      },
      {
        mode: 'post',
        tool: 'Read',
        timestamp: now,
        toolUseId: 'p1',
        sessionId: 'sess-live',
        toolOutput: {},
        outputSize: 100,
        success: true,
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['localStore']>['peekAllBuffers']
    >;

    // Persisted path: a checkpoint for sess-live (already reflected live via
    // the peeked buffer above) plus a genuinely different session,
    // sess-other.
    const persistedToday = [
      {
        sessionId: 'sess-live',
        toolSelectionMetrics: {
          score: 0.5,
          totalCalls: 5,
          penalizedCalls: 5,
          redundantReadCount: 5,
          repeatedFailureCount: 0,
          unusedOutputCount: 0,
        },
      },
      {
        sessionId: 'sess-other',
        toolSelectionMetrics: {
          score: 0.5,
          totalCalls: 5,
          penalizedCalls: 3,
          redundantReadCount: 0,
          repeatedFailureCount: 3,
          unusedOutputCount: 0,
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;

    const handler = createApiHandler({
      toolSelectionScorer: new ToolSelectionScorer(),
      localStore: { peekAllBuffers: () => peekedEvents },
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'local-1790000000000' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
        getTodaySessionIds: () => ['sess-live'],
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/tool-selection-score' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // sess-live contributes nothing here — neither its raw peeked-buffer
    // event nor its persisted checkpoint may be folded in, since this
    // --local process already holds its activity live. Only sess-other's
    // persisted checkpoint combines with the empty live score.
    expect(parsed.totalCalls).toBe(5);
    expect(parsed.repeatedFailureCount).toBe(3);
  });
});

describe('api-handler GET /api/model-usage', () => {
  it('returns 503 when modelUsageTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'modelUsageTracker' });
  });

  it('returns just this process live breakdown when no persisted-today sessions exist', async () => {
    const tracker = new ModelUsageTracker();
    tracker.recordUsage(
      'claude-sonnet-5',
      makeUsage({ inputTokens: 1000, outputTokens: 500 }),
      3.2,
    );
    const handler = createApiHandler({ modelUsageTracker: tracker });
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(tracker.getMetrics());
  });

  it('combines this process live breakdown with every other persisted-today session, excluding its own already-persisted entry', async () => {
    const tracker = new ModelUsageTracker();
    // Live, not-yet-persisted: $1 / 100 output tokens.
    tracker.recordUsage('model-a', makeUsage({ inputTokens: 0, outputTokens: 100 }), 1);
    const persistedToday = [
      {
        // Same session as the live tracker above — must NOT be double
        // counted on top of the live breakdown.
        sessionId: 'sess-own',
        modelBreakdown: {
          'model-a': {
            requestCount: 1,
            totalInputTokens: 0,
            totalOutputTokens: 100,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
      {
        sessionId: 'sess-other',
        modelBreakdown: {
          'model-a': {
            requestCount: 9,
            totalInputTokens: 0,
            totalOutputTokens: 900,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      modelUsageTracker: tracker,
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'sess-own' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // Own live ($1/100tok) is not double-counted with its own persisted entry
    // (also $1/100tok) — only sess-other's persisted entry is added on top:
    // 100 (live) + 900 (other) = 1000 output tokens, $1 + $1 = $2 total.
    // Weighted: $2 / 1000 = $0.002/token — not the naive average of $0.01 and
    // ~$0.00111 (~$0.0056), which would be wrong.
    expect(parsed.byModel['model-a'].totalOutputTokens).toBe(1000);
    expect(parsed.byModel['model-a'].totalCostUsd).toBeCloseTo(2);
    expect(parsed.byModel['model-a'].costPerMillionTokens).toBeCloseTo(2000);
    expect(parsed.byModel['model-a'].requestCount).toBe(10);
  });

  it('does not double-count a session this --local process already holds live (persisted copy of a drained session)', async () => {
    const tracker = new ModelUsageTracker();
    // Live, already reflected via the --local process's drain of sess-live:
    // $1 / 100 output tokens.
    tracker.recordUsage('model-a', makeUsage({ inputTokens: 0, outputTokens: 100 }), 1);
    const persistedToday = [
      {
        // sess-live's activity is already in the live tracker above (this
        // --local process drained it) — must NOT be added again, even
        // though its sessionId differs from the server's synthetic own id.
        sessionId: 'sess-live',
        modelBreakdown: {
          'model-a': {
            requestCount: 1,
            totalInputTokens: 0,
            totalOutputTokens: 100,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
      {
        sessionId: 'sess-other',
        modelBreakdown: {
          'model-a': {
            requestCount: 9,
            totalInputTokens: 0,
            totalOutputTokens: 900,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      modelUsageTracker: tracker,
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'local-1790000000000' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getSessionName: () => null,
        getTodaySessionIds: () => ['sess-live'],
      } as unknown as Parameters<typeof createApiHandler>[0]['liveSessionRegistry'],
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // sess-live's persisted entry (also $1/100tok) must not be added on top
    // of the identical live data — only sess-other's persisted entry is:
    // 100 (live) + 900 (other) = 1000 output tokens, $1 + $1 = $2 total.
    expect(parsed.byModel['model-a'].totalOutputTokens).toBe(1000);
    expect(parsed.byModel['model-a'].totalCostUsd).toBeCloseTo(2);
    expect(parsed.byModel['model-a'].requestCount).toBe(10);
  });

  it('does not double-count a token-only session the live trackers hold via hold(), which never made it a tool-call session', async () => {
    const tracker = new ModelUsageTracker();
    // The live trackers recorded model usage for sess-tokens, a chat-only
    // session with no tool call, so it was never touched: $1 / 100 output tokens.
    tracker.recordUsage('model-a', makeUsage({ inputTokens: 0, outputTokens: 100 }), 1);
    const liveSessionRegistry = new LiveSessionRegistry();
    liveSessionRegistry.hold('sess-tokens');
    const persistedToday = [
      {
        // Persisted copy of the same token-only session. Its usage is already
        // in the live tracker above, so it must not be added again.
        sessionId: 'sess-tokens',
        modelBreakdown: {
          'model-a': {
            requestCount: 1,
            totalInputTokens: 0,
            totalOutputTokens: 100,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
      {
        // Not held by any live tracker, so its persisted usage is added.
        sessionId: 'sess-other',
        modelBreakdown: {
          'model-a': {
            requestCount: 9,
            totalInputTokens: 0,
            totalOutputTokens: 900,
            totalCostUsd: 1,
            totalCacheReadTokens: 0,
            totalCacheCreationTokens: 0,
            totalThinkingTokens: 0,
          },
        },
      },
    ] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      modelUsageTracker: tracker,
      sessionTracker: {
        getMetrics: () =>
          ({ sessionId: 'this-process-live' }) as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['sessionTracker']>['getMetrics']
          >,
      },
      liveSessionRegistry,
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    // 100 (live, token-only) + 900 (sess-other) = 1000 output tokens, $2 total.
    // sess-tokens' persisted $1 / 100 tokens would make 1100 and $3 if not skipped.
    expect(parsed.byModel['model-a'].totalOutputTokens).toBe(1000);
    expect(parsed.byModel['model-a'].totalCostUsd).toBeCloseTo(2);
    expect(parsed.byModel['model-a'].requestCount).toBe(10);
  });

  it('ignores persisted-today sessions with no modelBreakdown field (legacy files)', async () => {
    const tracker = new ModelUsageTracker();
    tracker.recordUsage('model-a', makeUsage({ inputTokens: 100, outputTokens: 50 }), 0.5);
    const persistedToday = [{ sessionId: 'sess-legacy' }] as unknown as ReturnType<
      NonNullable<Parameters<typeof createApiHandler>[0]['sessionStore']>['loadTodaySessions']
    >;
    const handler = createApiHandler({
      modelUsageTracker: tracker,
      sessionStore: {
        loadTodaySessions: () => persistedToday,
        listSessions: () => [],
        loadSession: () => null,
      },
    });
    const req = { method: 'GET', url: '/api/model-usage' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(tracker.getMetrics());
  });
});

describe('api-handler GET /api/git-efficiency', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns 503 when gitWorkspaceReporter is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/git-efficiency' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'gitWorkspaceReporter' });
  });

  it('parses window/scope query params and returns gitWorkspaceReporter.report() as JSON', async () => {
    const fakeReport: GitWorkspaceReportWithWindow = {
      scope: { kind: 'repo', id: '/repo/.git' },
      metrics: { totalGitCommands: 3, commitCount: 3 } as GitWorkspaceReport['metrics'],
      rows: [],
      worstBehind: null,
      since: Date.now() - 7 * 86_400_000,
      until: Date.now(),
    };
    const reportArgs: Parameters<
      NonNullable<Parameters<typeof createApiHandler>[0]['gitWorkspaceReporter']>['report']
    >[0][] = [];
    const handler = createApiHandler({
      gitWorkspaceReporter: {
        report: (input) => {
          reportArgs.push(input);
          return fakeReport;
        },
        knownWorkspaces: () => new Map(),
      },
    });
    const req = {
      method: 'GET',
      url: '/api/git-efficiency?window=week&scope=repo%3A%2Frepo%2F.git',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fakeReport);
    expect(reportArgs).toHaveLength(1);
    expect(reportArgs[0].scope).toEqual({ kind: 'repo', id: '/repo/.git' });
    // 'week' is a 7-day window ending now, since < until.
    expect(reportArgs[0].since).toBeLessThan(reportArgs[0].until);
  });

  it('defaults to window=today and scope=all when no query params are given', async () => {
    const fakeReport: GitWorkspaceReportWithWindow = {
      scope: { kind: 'all' },
      metrics: {} as GitWorkspaceReport['metrics'],
      rows: [],
      worstBehind: null,
      since: Date.now() - 7 * 86_400_000,
      until: Date.now(),
    };
    const reportArgs: Parameters<
      NonNullable<Parameters<typeof createApiHandler>[0]['gitWorkspaceReporter']>['report']
    >[0][] = [];
    const handler = createApiHandler({
      gitWorkspaceReporter: {
        report: (input) => {
          reportArgs.push(input);
          return fakeReport;
        },
        knownWorkspaces: () => new Map(),
      },
    });
    const req = { method: 'GET', url: '/api/git-efficiency' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(reportArgs[0].scope).toEqual({ kind: 'all' });
  });

  it('replays sessionStore sessions into historical records and passes them to report()', async () => {
    // Exercises the actual composition point of a real bug this route once
    // had (double-counting a session replayed both at startup and here) —
    // no other test drove this route with a real sessionStore, so the fix
    // living in GitWorkspaceReporter.report() was covered, but this route's
    // own construction of the `historical` array it hands to report() was not.
    const fakeReport: GitWorkspaceReportWithWindow = {
      scope: { kind: 'all' },
      metrics: {} as GitWorkspaceReport['metrics'],
      rows: [],
      worstBehind: null,
      since: Date.now() - 7 * 86_400_000,
      until: Date.now(),
    };
    const reportArgs: Parameters<
      NonNullable<Parameters<typeof createApiHandler>[0]['gitWorkspaceReporter']>['report']
    >[0][] = [];
    const handler = createApiHandler({
      gitWorkspaceReporter: {
        report: (input) => {
          reportArgs.push(input);
          return fakeReport;
        },
        knownWorkspaces: () => new Map(),
      },
      sessionStore: {
        loadAllSessions: () => [
          {
            sessionId: 'hist-1',
            startTime: Date.now() - 3_600_000,
            timeline: [
              {
                timestamp: Date.now() - 3_600_000,
                toolName: 'Bash',
                durationMs: 50,
                success: true,
                command: 'git commit -m "historical commit"',
                // Not a real repo — this test proves the replay wiring runs
                // and reaches report(), not identity resolution (covered
                // elsewhere); an unresolvable cwd still yields a record.
                cwd: '/tmp/not-a-real-repo-xyz',
              },
            ],
          },
        ],
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/git-efficiency?window=week' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(reportArgs).toHaveLength(1);
    expect(reportArgs[0].historical).toBeDefined();
    expect(reportArgs[0].historical!.length).toBeGreaterThan(0);
    const gitRecord = reportArgs[0].historical!.find((r) => r.kind === 'git');
    expect(gitRecord).toBeDefined();
    expect(gitRecord!.sessionId).toBe('hist-1');
  });

  it('counts a live PR create and merge once after their session is saved', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-efficiency-saved-'));
    try {
      const store = new SessionStore({ storagePath: dir });
      const reporter = new GitWorkspaceReporter();
      const sessionId = 'sess-pr';
      const t0 = Date.now() - 60_000;
      const calls = [
        { toolName: 'mcp__github__create_pull_request', toolUseId: 'toolu_mcp_create' },
        { toolName: 'mcp__github__merge_pull_request', toolUseId: 'toolu_mcp_merge' },
        { toolName: 'Bash', toolUseId: 'toolu_gh_create', command: 'gh pr create --fill' },
        { toolName: 'Bash', toolUseId: 'toolu_gh_merge', command: 'gh pr merge 5 --squash' },
        // With no id, live and replayed records both key on session, time and tool.
        { toolName: 'mcp__github__create_pull_request', toolUseId: '' },
      ].map((call, i) => ({
        ...call,
        timestamp: t0 + i * 1_000,
        durationMs: 100,
        success: true,
        cwd: dir,
      }));
      for (const call of calls) reporter.recordToolCall({ id: call.toolUseId, sessionId, ...call });
      const handler = createApiHandler({ gitWorkspaceReporter: reporter, sessionStore: store });
      const prCounts = async (): Promise<{ created: number; merged: number }> => {
        const { res, body } = fakeRes();
        await handler(
          { method: 'GET', url: '/api/git-efficiency?window=week' } as IncomingMessage,
          res,
        );
        const { created, merged } = JSON.parse(body()).metrics.prMetrics;
        return { created, merged };
      };

      expect(await prCounts()).toEqual({ created: 3, merged: 2 });
      saveAsWriter(store, makeSummary({ sessionId, startTime: t0, timeline: calls }));
      expect(await prCounts()).toEqual({ created: 3, merged: 2 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a live PR create once after save when the saved session names a repo its cwd is outside', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-efficiency-saved-repo-'));
    try {
      const store = new SessionStore({ storagePath: dir });
      const reporter = new GitWorkspaceReporter();
      const sessionId = 'sess-pr-repo';
      const call = {
        toolName: 'mcp__github__create_pull_request',
        toolUseId: 'toolu_mcp_create_outside',
        timestamp: Date.now() - 60_000,
        durationMs: 100,
        success: true,
        cwd: dir,
      };
      reporter.recordToolCall({ id: call.toolUseId, sessionId, ...call });
      saveAsWriter(
        store,
        makeSummary({
          sessionId,
          startTime: call.timestamp,
          repoName: 'acme/widgets',
          timeline: [call],
        }),
      );
      const handler = createApiHandler({ gitWorkspaceReporter: reporter, sessionStore: store });
      const { res, body } = fakeRes();
      await handler(
        { method: 'GET', url: '/api/git-efficiency?window=week' } as IncomingMessage,
        res,
      );

      expect(JSON.parse(body()).metrics.prMetrics.created).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses the cached replay of a completed session across requests instead of re-replaying its timeline', async () => {
    // sessionStore.loadAllSessions() re-reads and re-parses from disk on every
    // call in production, so the returned session object is a different
    // reference each time — this stub mimics that by returning a fresh
    // object literal per call, with a timeline that would change the replay
    // result if it were ever actually re-replayed. Since a real completed
    // session's file never changes underneath it, seeing the SECOND
    // request's timeline reflected here would prove the cache isn't
    // being consulted.
    let calls = 0;
    const reportArgs: Parameters<
      NonNullable<Parameters<typeof createApiHandler>[0]['gitWorkspaceReporter']>['report']
    >[0][] = [];
    const handler = createApiHandler({
      gitWorkspaceReporter: {
        report: (input) => {
          reportArgs.push(input);
          return {
            scope: { kind: 'all' },
            metrics: {} as GitWorkspaceReport['metrics'],
            rows: [],
            worstBehind: null,
            since: Date.now() - 7 * 86_400_000,
            until: Date.now(),
          };
        },
        knownWorkspaces: () => new Map(),
      },
      sessionStore: {
        loadAllSessions: () => {
          calls += 1;
          return [
            {
              sessionId: 'hist-completed',
              startTime: Date.now() - 3_600_000,
              outcome: 'completed',
              timeline: [
                {
                  timestamp: Date.now() - 3_600_000,
                  toolName: 'Bash',
                  durationMs: 50,
                  success: true,
                  command: calls === 1 ? 'git commit -m "first"' : 'git commit -m "second"',
                  cwd: '/tmp/not-a-real-repo-xyz',
                },
              ],
            },
          ];
        },
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/git-efficiency?window=week' } as IncomingMessage;

    await handler(req, fakeRes().res);
    await handler(req, fakeRes().res);

    expect(calls).toBe(2);
    expect(reportArgs).toHaveLength(2);
    // Deep-equal, not just recordId — the second request's stub timeline
    // says "second" instead of "first"; if that leaked through, this would
    // catch it via the classified event's own `command` field even though
    // recordId is derived only from sessionId+index and wouldn't move.
    expect(reportArgs[1].historical).toEqual(reportArgs[0].historical);
    const gitRecord = reportArgs[0].historical!.find((r) => r.kind === 'git');
    expect(gitRecord?.kind === 'git' && gitRecord.gitEvent.command).toBe('git commit -m "first"');
  });

  it('lists in PR activity only the closes, reopens and merges that happened', async () => {
    const now = new Date(2026, 9, 29, 12).getTime();
    jest.useFakeTimers({
      now,
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
    });
    const reporter = new GitWorkspaceReporter();
    const steps: [string, Partial<ToolCallRecord>][] = [
      ['gh pr close 5', { success: false }],
      ['gh pr merge 6', { success: false }],
      ['gh pr close 7 | tail', {}],
      ['gh pr close 8', {}],
      ['gh pr reopen 8', {}],
      ['gh pr merge 9', {}],
    ];
    steps.forEach(([command, extra], i) => {
      reporter.recordToolCall({
        id: `r-${i}`,
        sessionId: 's-1',
        toolName: 'Bash',
        toolUseId: `tu-${i}`,
        timestamp: now - 60_000 + i,
        durationMs: 1,
        success: true,
        command,
        cwd: os.tmpdir(),
        ...extra,
      });
    });
    const handler = createApiHandler({ gitWorkspaceReporter: reporter });
    const { res, status, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/git-efficiency' } as IncomingMessage, res);

    expect(status()).toBe(200);
    const { prMetrics } = (JSON.parse(body()) as GitWorkspaceReportWithWindow).metrics;
    expect(prMetrics.prActivity.map((e) => `${e.action} ${e.prNumber}`)).toEqual([
      'close 8',
      'reopen 8',
      'merge 9',
    ]);
    expect(prMetrics.merged).toBe(1);
  });
});

describe('api-handler GET /api/context', () => {
  it('returns 503 when contextTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/context' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'contextTracker' });
  });

  it('calls getMetrics() with undefined sessionId when no query param is given', async () => {
    const fakeMetrics = {
      turnCount: 5,
      growth: { startTokens: 1000, currentTokens: 1500, deltaTokens: 500 },
      currentBreakdown: { system: 100, tools: 200, user: 300, assistant: 400 },
      fillPercent: 42,
      contextWindow: 200000,
      toolContributions: [],
      history: [],
    };
    const getMetrics = jest.fn(() => fakeMetrics);
    const handler = createApiHandler({ contextTracker: { getMetrics } });
    const req = { method: 'GET', url: '/api/context' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
    expect(getMetrics).toHaveBeenCalledWith(undefined);
  });

  it('forwards the sessionId query param to getMetrics()', async () => {
    const fakeMetrics = {
      turnCount: 3,
      growth: { startTokens: 1000, currentTokens: 1200, deltaTokens: 200 },
      currentBreakdown: { system: 50, tools: 100, user: 150, assistant: 200 },
      fillPercent: 10,
      contextWindow: 200000,
      toolContributions: [],
      history: [],
    };
    const getMetrics = jest.fn(() => fakeMetrics);
    const handler = createApiHandler({ contextTracker: { getMetrics } });
    const req = { method: 'GET', url: '/api/context?sessionId=sess-abc' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
    expect(getMetrics).toHaveBeenCalledWith('sess-abc');
  });

  it("recomputes metrics from peekAllBuffers when this process's own registry has zero turns for the session", async () => {
    const emptyMetrics = {
      turnCount: 0,
      growth: { startTokens: 0, currentTokens: 0, deltaTokens: 0 },
      currentBreakdown: { system: 0, tools: 0, user: 0, assistant: 0 },
      fillPercent: 0,
      contextWindow: 200_000,
      toolContributions: [],
      history: [],
    };
    const handler = createApiHandler({
      contextTracker: { getMetrics: () => emptyMetrics },
      localStore: {
        peekAllBuffers: () => [
          {
            mode: 'post',
            sessionId: 'sess-other-process',
            timestamp: 1_000,
            tool: 'Read',
            outputSize: 40_000,
          },
          {
            mode: 'token',
            sessionId: 'sess-other-process',
            timestamp: 2_000,
            inputTokens: 10_000,
            outputTokens: 5_000,
            cacheReadTokens: 50_000,
            cacheCreationTokens: 20_000,
            model: 'claude-opus-4-6',
          },
        ],
      },
    });
    const req = {
      method: 'GET',
      url: '/api/context?sessionId=sess-other-process',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as { turnCount: number; fillPercent: number };
    expect(result.turnCount).toBe(1);
    // claude-opus-4-6 has a 1M context window, so the recomputed tracker grows
    // past the 200K default: 80,000 / 1,000,000 = 8%.
    expect(result.fillPercent).toBe(8);
  });

  it('falls back to the empty local default when no buffer events match the session either', async () => {
    const emptyMetrics = {
      turnCount: 0,
      growth: { startTokens: 0, currentTokens: 0, deltaTokens: 0 },
      currentBreakdown: { system: 0, tools: 0, user: 0, assistant: 0 },
      fillPercent: 0,
      contextWindow: 200_000,
      toolContributions: [],
      history: [],
    };
    const handler = createApiHandler({
      contextTracker: { getMetrics: () => emptyMetrics },
      localStore: {
        peekAllBuffers: () => [{ mode: 'token', sessionId: 'unrelated-session', timestamp: 2_000 }],
      },
    });
    const req = {
      method: 'GET',
      url: '/api/context?sessionId=sess-with-no-data',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(emptyMetrics);
  });
});

describe('api-handler GET /api/context-composition', () => {
  it('returns 503 when contextCompositionTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/context-composition' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns context composition metrics as JSON', async () => {
    const fakeMetrics = {
      currentFillPercent: 62,
      currentBreakdown: {
        system_prompt: 1000,
        conversation_history: 3000,
        tool_results: 5000,
        injected_file_content: 500,
        other: 100,
      },
      turnCount: 5,
      thresholdAlerts: [],
      dominanceAlerts: [],
      history: [],
      note: '',
    };
    const handler = createApiHandler({
      contextCompositionTracker: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['contextCompositionTracker'],
    });
    const req = { method: 'GET', url: '/api/context-composition' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('api-handler GET /api/context-efficiency', () => {
  it('returns 503 when contextEfficiencyTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/context-efficiency' } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
  });

  it('returns context efficiency metrics as JSON', async () => {
    const fakeMetrics = {
      uniqueFilesRead: 12,
      totalReadOperations: 20,
      repeatedReadCount: 8,
      repeatedReadRatio: 0.4,
      topRepeatedFiles: [{ file: 'src/index.ts', readCount: 4 }],
    };
    const handler = createApiHandler({
      contextEfficiencyTracker: { getMetrics: () => fakeMetrics } as unknown as Parameters<
        typeof createApiHandler
      >[0]['contextEfficiencyTracker'],
    });
    const req = { method: 'GET', url: '/api/context-efficiency' } as IncomingMessage;
    const { res, status, body, headers } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(headers()['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(body())).toEqual(fakeMetrics);
  });
});

describe('buildContextReplayEvents', () => {
  it('maps a post event to a tool replay event using tool/outputSize fields', () => {
    const events = buildContextReplayEvents(
      [{ mode: 'post', sessionId: 'sess-1', timestamp: 1_000, tool: 'Bash', outputSize: 500 }],
      'sess-1',
    );
    expect(events).toEqual([
      { kind: 'tool', timestamp: 1_000, toolName: 'Bash', outputSizeBytes: 500 },
    ]);
  });

  it('maps a token event to a token replay event, defaulting missing numeric fields to 0', () => {
    const events = buildContextReplayEvents(
      [{ mode: 'token', sessionId: 'sess-1', timestamp: 2_000, inputTokens: 100 }],
      'sess-1',
    );
    expect(events).toEqual([
      {
        kind: 'token',
        timestamp: 2_000,
        inputTokens: 100,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        model: 'unknown',
      },
    ]);
  });

  it('ignores pre events and events belonging to a different session', () => {
    const events = buildContextReplayEvents(
      [
        { mode: 'pre', sessionId: 'sess-1', timestamp: 1_000, tool: 'Bash' },
        { mode: 'post', sessionId: 'sess-2', timestamp: 1_000, tool: 'Bash', outputSize: 500 },
      ],
      'sess-1',
    );
    expect(events).toEqual([]);
  });

  it('skips events with a non-numeric timestamp', () => {
    const events = buildContextReplayEvents(
      [{ mode: 'token', sessionId: 'sess-1', timestamp: 'not-a-number', inputTokens: 100 }],
      'sess-1',
    );
    expect(events).toEqual([]);
  });
});

describe('api-handler GET /api/activity-heatmap', () => {
  it('returns view=today buckets sized to elapsed time since local midnight', async () => {
    const handler = createApiHandler({
      toolCallBuffer: { getRecords: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/activity-heatmap?view=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(result.bucketSizeMs).toBe(900_000);
    expect(Array.isArray(result.buckets)).toBe(true);
    expect(result.buckets.length).toBeGreaterThan(0);
    expect(result.maxCount).toBeGreaterThanOrEqual(1);
  });

  it('defaults to view=today when no view param is given', async () => {
    const handler = createApiHandler({
      toolCallBuffer: { getRecords: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/activity-heatmap' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body()).bucketSizeMs).toBe(900_000);
  });

  it('buckets both toolCallBuffer records and today-sessions timeline entries by 15-minute window', async () => {
    const now = Date.now();
    const startMs = new Date(now);
    startMs.setHours(0, 0, 0, 0);
    const start = startMs.getTime();
    const handler = createApiHandler({
      toolCallBuffer: {
        getRecords: () =>
          [
            {
              id: 'r1',
              sessionId: 's1',
              toolName: 'Read',
              toolUseId: 't1',
              timestamp: start + 60_000,
              durationMs: 10,
              success: true,
            },
          ] as unknown as ReturnType<
            NonNullable<Parameters<typeof createApiHandler>[0]['toolCallBuffer']>['getRecords']
          >,
      },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 's2',
            timeline: [{ timestamp: start + 61_000, toolName: 'Edit', success: true }],
          },
        ],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/activity-heatmap?view=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Both events land in bucket 0 (00:00-00:15) → count 2.
    expect(result.buckets[0]).toBe(2);
  });

  it('includes a cross-midnight session (started yesterday, still active) via loadSessionsOverlappingToday', async () => {
    const now = Date.now();
    const startMs = new Date(now);
    startMs.setHours(0, 0, 0, 0);
    const start = startMs.getTime();
    const handler = createApiHandler({
      toolCallBuffer: { getRecords: () => [] },
      sessionStore: {
        // Excluded by loadTodaySessions() — its filename date is yesterday's.
        loadTodaySessions: () => [],
        // loadSessionsOverlappingToday() must supply it instead. Its timeline
        // has one entry before local midnight (must be excluded from the
        // bucket count) and one entry after (must be included).
        loadSessionsOverlappingToday: () => [
          {
            sessionId: 'cross-midnight',
            timeline: [
              { timestamp: start - 60_000, toolName: 'Read', success: true },
              { timestamp: start + 61_000, toolName: 'Edit', success: true },
            ],
          },
        ],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/activity-heatmap?view=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    // Only the post-midnight entry counts.
    expect(result.buckets[0]).toBe(1);
  });

  it("buckets only today's timeline entries of a session resumed from an older start date (loadSessionsWithActivityToday)", async () => {
    const startMs = localStartOfDay();
    const handler = createApiHandler({
      toolCallBuffer: { getRecords: () => [] },
      sessionStore: {
        loadTodaySessions: () => [],
        // Only loadSessionsWithActivityToday() returns it: its filename date is
        // older than the 2-day overlap window. Entries before local midnight
        // must not count; the two entries in the first 15-minute bucket must.
        loadSessionsOverlappingToday: () => [],
        loadSessionsWithActivityToday: () => [
          {
            sessionId: 'resumed-heatmap',
            timeline: [
              { timestamp: startMs - 3 * 24 * 60 * 60 * 1000, toolName: 'Read', success: true },
              { timestamp: startMs - 60_000, toolName: 'Read', success: true },
              { timestamp: startMs + 60_000, toolName: 'Edit', success: true },
              { timestamp: startMs + 61_000, toolName: 'Edit', success: true },
            ],
          },
        ],
        loadAllSessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/activity-heatmap?view=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body()) as { buckets: number[] };
    expect(result.buckets[0]).toBe(2);
    expect(result.buckets.reduce((sum, n) => sum + n, 0)).toBe(2);
  });

  it('returns view=history days aggregated by local date, walking each timeline entry rather than attributing the whole toolCallCount to the start day', async () => {
    const todayStart = localStartOfDay();
    const todayKey = localDateKey(todayStart);
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [
          {
            startTime: todayStart + 60_000,
            // Must be IGNORED — only the timeline entries below should be
            // counted (mirroring the already-correct view=today branch).
            toolCallCount: 999,
            timeline: [
              { timestamp: todayStart + 60_000 },
              { timestamp: todayStart + 120_000 },
              { timestamp: todayStart + 180_000 },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/activity-heatmap?view=history&weeks=1',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    expect(Array.isArray(result.days)).toBe(true);
    const todayEntry = result.days.find((d: { date: string }) => d.date === todayKey);
    expect(todayEntry).toBeDefined();
    expect(todayEntry.count).toBe(3);
    expect(result.maxCount).toBeGreaterThanOrEqual(3);
  });

  it("attributes a cross-midnight session's timeline entries to the local day each one actually happened on, not the session's start day", async () => {
    const todayStart = localStartOfDay();
    const todayKey = localDateKey(todayStart);
    const yesterdayEntryTs = todayStart - 1_800_000; // 30 min before local midnight
    const yesterdayKey = localDateKey(yesterdayEntryTs);
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [
          {
            // Started yesterday evening...
            startTime: todayStart - 3_600_000,
            // ...and the OLD code would have dumped this whole count onto
            // yesterday's bucket (the start day) and left today's at 0.
            toolCallCount: 10,
            timeline: [
              { timestamp: yesterdayEntryTs },
              { timestamp: todayStart + 600_000 },
              { timestamp: todayStart + 1_200_000 },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/activity-heatmap?view=history&weeks=2',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const todayEntry = result.days.find((d: { date: string }) => d.date === todayKey);
    const yesterdayEntry = result.days.find((d: { date: string }) => d.date === yesterdayKey);
    expect(todayEntry?.count).toBe(2);
    expect(yesterdayEntry?.count).toBe(1);
  });

  it('falls back to attributing toolCallCount to the start day for a session with no timeline field, instead of contributing zero', async () => {
    const todayStart = localStartOfDay();
    const todayKey = localDateKey(todayStart);
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        loadAllSessions: () => [
          {
            // `timeline` was only added to persisted sessions ~2026-06-02
            // (session-store.ts) — this route's default 12-week window
            // still reaches sessions saved before that field existed. Such
            // a session has no `timeline` property at all (not an empty
            // array).
            startTime: todayStart + 60_000,
            toolCallCount: 5,
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = {
      method: 'GET',
      url: '/api/activity-heatmap?view=history&weeks=1',
    } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const result = JSON.parse(body());
    const todayEntry = result.days.find((d: { date: string }) => d.date === todayKey);
    // A bare `if (!session.timeline) continue;` would skip this session
    // entirely, silently zeroing out all history predating the timeline
    // field instead of falling back to the old (still non-zero)
    // toolCallCount/start-day attribution.
    expect(todayEntry?.count).toBe(5);
  });

  it("uses the tz query param, not the server process's own timezone, for view=today", async () => {
    jest.useFakeTimers();
    try {
      const now = Date.UTC(2026, 5, 10, 12, 0, 0);
      jest.setSystemTime(now);

      // Asia/Kolkata (UTC+5:30), computed via the same shared helper the
      // route itself calls, so this test is not tied to any one host
      // timezone. Guard against a vacuous scenario by checking Kolkata
      // against an explicit UTC computation — not against "whatever this
      // test process's own default timezone happens to be" (that would
      // itself go vacuous, and wrongly fail this guard, if the suite ever
      // ran with TZ=Asia/Kolkata or an equal-offset zone like Asia/Colombo).
      const kolkataStart = localStartOfDay(now, 'Asia/Kolkata');
      expect(kolkataStart).not.toBe(localStartOfDay(now, 'UTC'));
      const defaultStart = localStartOfDay(now);

      const recordTs = kolkataStart + 60_000;
      const handler = createApiHandler({
        toolCallBuffer: {
          getRecords: () =>
            [
              {
                id: 'r1',
                sessionId: 's1',
                toolName: 'Read',
                toolUseId: 't1',
                timestamp: recordTs,
                durationMs: 10,
                success: true,
              },
            ] as unknown as ReturnType<
              NonNullable<Parameters<typeof createApiHandler>[0]['toolCallBuffer']>['getRecords']
            >,
        },
        sessionStore: {
          loadTodaySessions: () => [],
          loadAllSessions: () => [],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });

      const reqWithTz = {
        method: 'GET',
        url: '/api/activity-heatmap?view=today&tz=Asia%2FKolkata',
      } as IncomingMessage;
      const { res: resWithTz, status: statusWithTz, body: bodyWithTz } = fakeRes();
      await handler(reqWithTz, resWithTz);
      expect(statusWithTz()).toBe(200);
      const resultWithTz = JSON.parse(bodyWithTz());
      expect(resultWithTz.startTimestamp).toBe(kolkataStart);
      expect((resultWithTz.buckets as number[]).reduce((sum, n) => sum + n, 0)).toBe(1);

      const reqWithoutTz = {
        method: 'GET',
        url: '/api/activity-heatmap?view=today',
      } as IncomingMessage;
      const { res: resNoTz, status: statusNoTz, body: bodyNoTz } = fakeRes();
      await handler(reqWithoutTz, resNoTz);
      expect(statusNoTz()).toBe(200);
      const resultNoTz = JSON.parse(bodyNoTz());
      expect(resultNoTz.startTimestamp).toBe(defaultStart);
    } finally {
      jest.useRealTimers();
    }
  });

  it("uses the tz query param, not the server process's own timezone, for view=history day-keying", async () => {
    jest.useFakeTimers();
    try {
      const now = Date.UTC(2026, 5, 10, 12, 0, 0);
      jest.setSystemTime(now);

      const kolkataStart = localStartOfDay(now, 'Asia/Kolkata');
      // See the view=today test above for why this guards against UTC
      // specifically rather than against this process's own default tz.
      expect(kolkataStart).not.toBe(localStartOfDay(now, 'UTC'));

      const entryTs = kolkataStart + 60_000;
      const kolkataKey = localDateKey(entryTs, 'Asia/Kolkata');
      const defaultKey = localDateKey(entryTs);
      const handler = createApiHandler({
        sessionStore: {
          loadTodaySessions: () => [],
          loadAllSessions: () => [
            {
              startTime: entryTs,
              toolCallCount: 1,
              timeline: [{ timestamp: entryTs }],
            },
          ],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });

      const reqWithTz = {
        method: 'GET',
        url: '/api/activity-heatmap?view=history&weeks=1&tz=Asia%2FKolkata',
      } as IncomingMessage;
      const { res: resWithTz, status: statusWithTz, body: bodyWithTz } = fakeRes();
      await handler(reqWithTz, resWithTz);
      expect(statusWithTz()).toBe(200);
      const resultWithTz = JSON.parse(bodyWithTz());
      const kolkataDay = (resultWithTz.days as Array<{ date: string; count: number }>).find(
        (d) => d.date === kolkataKey,
      );
      expect(kolkataDay?.count).toBe(1);

      const reqWithoutTz = {
        method: 'GET',
        url: '/api/activity-heatmap?view=history&weeks=1',
      } as IncomingMessage;
      const { res: resNoTz, status: statusNoTz, body: bodyNoTz } = fakeRes();
      await handler(reqWithoutTz, resNoTz);
      expect(statusNoTz()).toBe(200);
      const resultNoTz = JSON.parse(bodyNoTz());
      const defaultDay = (resultNoTz.days as Array<{ date: string; count: number }>).find(
        (d) => d.date === defaultKey,
      );
      expect(defaultDay?.count).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("falls back to the server's own timezone (200, not 500) when tz is not a recognized IANA name", async () => {
    // Intl.DateTimeFormat throws a RangeError on an unrecognized timeZone —
    // reachable without any client bug via ICU version skew between the
    // browser and this server's Node/ICU. That must degrade to the default
    // behavior for the whole panel, not surface as a 500.
    jest.useFakeTimers();
    try {
      const now = Date.UTC(2026, 5, 10, 12, 0, 0);
      jest.setSystemTime(now);
      const handler = createApiHandler({
        toolCallBuffer: { getRecords: () => [] },
        sessionStore: {
          loadTodaySessions: () => [],
          loadAllSessions: () => [],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      const req = {
        method: 'GET',
        url: '/api/activity-heatmap?view=today&tz=Not%2FARealZone',
      } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      expect(JSON.parse(body()).startTimestamp).toBe(localStartOfDay(now));
    } finally {
      jest.useRealTimers();
    }
  });

  it('trims whitespace from tz before validating and forwarding it', async () => {
    jest.useFakeTimers();
    try {
      const now = Date.UTC(2026, 5, 10, 12, 0, 0);
      jest.setSystemTime(now);
      const kolkataStart = localStartOfDay(now, 'Asia/Kolkata');

      const handler = createApiHandler({
        toolCallBuffer: { getRecords: () => [] },
        sessionStore: {
          loadTodaySessions: () => [],
          loadAllSessions: () => [],
          listSessions: () => [],
          loadSession: () => null,
        } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      });
      // Leading space (`%20`) is inside the emptiness check but must not
      // survive into what's actually forwarded to localStartOfDay — a
      // space-padded IANA name would otherwise fail Intl.DateTimeFormat's
      // validation and silently fall back to the server's own timezone
      // instead of Kolkata.
      const req = {
        method: 'GET',
        url: '/api/activity-heatmap?view=today&tz=%20Asia%2FKolkata',
      } as IncomingMessage;
      const { res, status, body } = fakeRes();
      await handler(req, res);
      expect(status()).toBe(200);
      expect(JSON.parse(body()).startTimestamp).toBe(kolkataStart);
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns 400 invalid_view for an unrecognized view param', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/activity-heatmap?view=bogus' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({
      error: 'invalid_view',
      message: 'Use view=today or view=history',
    });
  });

  it('returns 500 internal_error when computing the response throws', async () => {
    const handler = createApiHandler({
      toolCallBuffer: {
        getRecords: () => {
          throw new Error('boom');
        },
      },
    });
    const req = { method: 'GET', url: '/api/activity-heatmap?view=today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(500);
    expect(JSON.parse(body())).toEqual({ error: 'internal_error' });
  });
});

describe('api-handler GET /api/workflows/:runId', () => {
  const RUN_ID = 'wf_abc12345-6dd';
  const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  type Deps = Parameters<typeof createApiHandler>[0];

  it('serves the on-disk rollup (200) when the run has terminated', async () => {
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: (id: string) => {
          expect(id).toBe(RUN_ID);
          return {
            workflow_run_id: RUN_ID,
            parent_session_id: SESSION,
            workflow_name: 'demo',
            status: 'completed',
            incomplete: false,
            default_model: 'claude-opus-4-7',
            started_at: 1000,
            duration_ms: 5000,
            agent_count: 1,
            total_tokens: 430,
            total_usd: 0.02,
            observed_phases: 2,
            declared_parallel_widths: [],
            token_reconciliation_delta: 0,
            run_source: 'script',
            workflow_json_path: '/x/wf.json',
            agents: [],
            topology: null,
          };
        },
      } as unknown as Deps['workflowStore'],
    });
    const req = { method: 'GET', url: `/api/workflows/${RUN_ID}` } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.run.status).toBe('completed');
    expect(parsed.run.runId).toBe(RUN_ID);
  });

  it('falls back to a live detail (200, status running) when no rollup exists yet', async () => {
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: () => null, // still running → no rollup on disk
      } as unknown as Deps['workflowStore'],
      subagentTimeline: {
        getSubagentsForSession: () => ({
          window: { startMs: 0, endMs: 0 },
          agents: [],
          peak: { count: 0, atMs: null },
        }),
        getAgentCalls: () => ({ calls: [] }),
        getRunLive: (id: string) => {
          expect(id).toBe(RUN_ID);
          return {
            runId: RUN_ID,
            parentSessionId: SESSION,
            workflowName: 'live-demo',
            defaultModel: 'claude-opus-4-7',
            startedAt: 1000,
            durationMs: 20000,
            agentCount: 1,
            totalTokens: 430,
            totalUsd: 0.02,
            scriptPath: '/x/scripts/live-demo-wf_abc12345-6dd.js',
            topology: {
              workflowName: 'live-demo',
              declaredPhases: 2,
              declaredPhaseCalls: 2,
              declaredAgents: 1,
              declaredParallelWidths: [],
            },
            agents: [
              {
                agentId: 'a45d96d201bf2f1ef',
                label: 'agent a45d96d2',
                model: 'claude-opus-4-7',
                durationMs: 20000,
                tokens: 430,
                toolCalls: 3,
                startedAt: 1000,
              },
            ],
          };
        },
      } as unknown as Deps['subagentTimeline'],
    });
    const req = { method: 'GET', url: `/api/workflows/${RUN_ID}` } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.run.status).toBe('running');
    expect(parsed.run.incomplete).toBe(true);
    expect(parsed.run.runId).toBe(RUN_ID);
    expect(parsed.run.workflowName).toBe('live-demo');
    expect(parsed.run.workflowJsonPath).toBe('');
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].state).toBe('running');
    expect(parsed.agents[0].toolCalls).toBe(3);
    expect(parsed.topology.declaredPhases).toBe(2);
  });

  it('falls back to the runId as the name when the live script name is absent', async () => {
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: () => null,
      } as unknown as Deps['workflowStore'],
      subagentTimeline: {
        getSubagentsForSession: () => ({
          window: { startMs: 0, endMs: 0 },
          agents: [],
          peak: { count: 0, atMs: null },
        }),
        getAgentCalls: () => ({ calls: [] }),
        getRunLive: () => ({
          runId: RUN_ID,
          parentSessionId: SESSION,
          workflowName: null,
          defaultModel: '',
          startedAt: 1000,
          durationMs: 0,
          agentCount: 1,
          totalTokens: 10,
          totalUsd: null,
          scriptPath: null,
          topology: null,
          agents: [
            {
              agentId: 'a45d96d201bf2f1ef',
              label: 'agent a45d96d2',
              model: '',
              durationMs: 0,
              tokens: 10,
              toolCalls: 0,
              startedAt: 1000,
            },
          ],
        }),
      } as unknown as Deps['subagentTimeline'],
    });
    const req = { method: 'GET', url: `/api/workflows/${RUN_ID}` } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect(parsed.run.workflowName).toBe(RUN_ID);
    expect(parsed.run.totalUsd).toBeNull();
    expect(parsed.topology).toBeNull();
  });

  it('404s when neither a rollup nor live data exists', async () => {
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: () => null,
      } as unknown as Deps['workflowStore'],
      subagentTimeline: {
        getSubagentsForSession: () => ({
          window: { startMs: 0, endMs: 0 },
          agents: [],
          peak: { count: 0, atMs: null },
        }),
        getAgentCalls: () => ({ calls: [] }),
        getRunLive: () => null,
      } as unknown as Deps['subagentTimeline'],
    });
    const req = { method: 'GET', url: `/api/workflows/${RUN_ID}` } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
    expect(JSON.parse(body())).toEqual({ error: 'not_found' });
  });

  it('404s when the run is absent and no subagentTimeline dep is wired', async () => {
    const handler = createApiHandler({
      workflowStore: {
        listRuns: () => [],
        getRun: () => null,
      } as unknown as Deps['workflowStore'],
    });
    const req = { method: 'GET', url: `/api/workflows/${RUN_ID}` } as IncomingMessage;
    const { res, status } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(404);
  });
});

describe('computeCrossProcessLiveSessionIds', () => {
  it('unions registry-live ids with recent buffer-only ids', () => {
    const now = Date.now();
    const ids = computeCrossProcessLiveSessionIds({
      liveSessionRegistry: { getLiveSessions: () => ['from-registry'], getSessionName: () => null },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'from-buffer-only', timestamp: now - 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids.sort()).toEqual(['from-buffer-only', 'from-registry']);
  });

  it('excludes buffer ids older than the staleness threshold', () => {
    const now = Date.now();
    const ids = computeCrossProcessLiveSessionIds({
      liveSessionRegistry: { getLiveSessions: () => [], getSessionName: () => null },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'stale', timestamp: now - 200_000 },
          { mode: 'post', sessionId: 'fresh', timestamp: now - 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['fresh']);
  });

  it('excludes synthetic session ids seen only via the buffer', () => {
    const now = Date.now();
    const ids = computeCrossProcessLiveSessionIds({
      liveSessionRegistry: { getLiveSessions: () => [], getSessionName: () => null },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'local-1730000000000', timestamp: now - 1_000 },
          { mode: 'post', sessionId: 'real-session', timestamp: now - 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['real-session']);
  });

  it('dedups an id present in both the registry and the buffer', () => {
    const now = Date.now();
    const ids = computeCrossProcessLiveSessionIds({
      liveSessionRegistry: { getLiveSessions: () => ['shared'], getSessionName: () => null },
      localStore: {
        peekAllBuffers: () => [{ mode: 'post', sessionId: 'shared', timestamp: now - 1_000 }],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['shared']);
  });

  it('returns an empty array when neither dependency is available', () => {
    const ids = computeCrossProcessLiveSessionIds({} as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual([]);
  });
});

describe('computeCrossProcessTodaySessionIds', () => {
  it('unions registry today-seen ids with today-scoped buffer-only ids', () => {
    const now = Date.now();
    const ids = computeCrossProcessTodaySessionIds({
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => ['from-registry'],
        getSessionName: () => null,
      },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'from-buffer-only', timestamp: now - 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids.sort()).toEqual(['from-buffer-only', 'from-registry']);
  });

  it('keeps a session seen only via the registry beyond the 3-minute live window', () => {
    // The whole point of this helper vs. computeCrossProcessLiveSessionIds:
    // an idle-but-still-open session (no tool calls for >3 min) must still
    // show up here even though getLiveSessions() would have evicted it.
    const ids = computeCrossProcessTodaySessionIds({
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => ['idle-but-open-today'],
        getSessionName: () => null,
      },
      localStore: { peekAllBuffers: () => [] },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['idle-but-open-today']);
  });

  it('excludes buffer ids from before local midnight', () => {
    const startOfToday = localStartOfDay();
    const ids = computeCrossProcessTodaySessionIds({
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => [],
        getSessionName: () => null,
      },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'yesterday', timestamp: startOfToday - 1_000 },
          { mode: 'post', sessionId: 'today', timestamp: startOfToday + 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['today']);
  });

  it('excludes synthetic session ids seen only via the buffer', () => {
    const now = Date.now();
    const ids = computeCrossProcessTodaySessionIds({
      liveSessionRegistry: {
        getLiveSessions: () => [],
        getTodaySessionIds: () => [],
        getSessionName: () => null,
      },
      localStore: {
        peekAllBuffers: () => [
          { mode: 'post', sessionId: 'local-1730000000000', timestamp: now - 1_000 },
          { mode: 'post', sessionId: 'real-session', timestamp: now - 1_000 },
        ],
      },
    } as unknown as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual(['real-session']);
  });

  it('returns an empty array when neither dependency is available', () => {
    const ids = computeCrossProcessTodaySessionIds({} as Parameters<typeof createApiHandler>[0]);
    expect(ids).toEqual([]);
  });
});

describe('api-handler — session_intent is never exposed on the HTTP surface', () => {
  // session_intent (the first user prompt) is SENSITIVE content: captured only
  // under recordContent, redacted, and persisted for the MCP tools + 0o600 disk
  // summary — but the dashboard HTTP surface is broader, so every route that
  // returns a session must drop it. These guard against a regression that would
  // silently leak intent while every other assertion stays green.
  const INTENT = 'redacted first prompt text';

  const summaryWithIntent = {
    sessionId: 'sess-intent-1',
    startTime: Date.now() - 5000,
    toolCallCount: 10,
    developer: 'alice',
    sessionName: 'my session',
    sessionNameSource: 'ai-title',
    sessionIntent: INTENT,
  };

  it('GET /api/session/current strips sessionIntent from live metrics', async () => {
    const handler = createApiHandler({
      sessionTracker: {
        getMetrics: () => ({ sessionId: 'sess-intent-1', toolCallCount: 3, sessionIntent: INTENT }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
    });
    const req = { method: 'GET', url: '/api/session/current' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body());
    expect('sessionIntent' in parsed).toBe(false);
  });

  it('GET /api/session/today strips sessionIntent from each summary', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [summaryWithIntent],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/session/today' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed.length).toBe(1);
    expect('sessionIntent' in parsed[0]!).toBe(false);
    // the non-sensitive fields still come through
    expect(parsed[0]!.sessionName).toBe('my session');
  });

  it('GET /api/sessions strips sessionIntent from the slimmed list', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadAllSessions: () => [summaryWithIntent],
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Array<Record<string, unknown>>;
    expect(parsed.length).toBe(1);
    expect('sessionIntent' in parsed[0]!).toBe(false);
  });

  it('GET /api/sessions/:id strips sessionIntent from the detail response', async () => {
    const handler = createApiHandler({
      sessionStore: {
        loadTodaySessions: () => [],
        listSessions: () => [],
        loadSession: (id: string) => (id === 'sess-intent-1' ? summaryWithIntent : null),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const req = { method: 'GET', url: '/api/sessions/sess-intent-1' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const parsed = JSON.parse(body()) as Record<string, unknown>;
    expect('sessionIntent' in parsed).toBe(false);
    expect(parsed.sessionName).toBe('my session');
  });
});

function makeSummary(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
  const now = Date.now();
  return {
    sessionId: `sess-${now}`,
    sessionName: 'my-project',
    sessionNameSource: null,
    sessionIntent: null,
    repoName: null,
    startTime: now - 60_000,
    endTime: now,
    durationMs: 60_000,
    toolCallCount: 10,
    developer: 'alice',
    model: 'claude-sonnet-4-20250514',
    toolBreakdown: {},
    skillBreakdown: {},
    filesRead: [],
    filesModified: [],
    linesAdded: 0,
    linesRemoved: 0,
    bashCommandCount: 0,
    testRunCount: 0,
    testPassCount: 0,
    buildRunCount: 0,
    buildPassCount: 0,
    estimatedCostUsd: 56.02,
    subagentCostUsd: 12.5,
    tokensInput: 143_758,
    tokensOutput: 383_743,
    tokensThinking: 0,
    tokensCacheRead: 171_800_083,
    tokensCacheCreation: 3_409_635,
    cacheSavingsUsd: 4.2,
    efficiencyScore: null,
    toolSelectionMetrics: null,
    modelBreakdown: {
      'claude-sonnet-5': {
        requestCount: 44,
        totalInputTokens: 143_758,
        totalOutputTokens: 383_743,
        totalCostUsd: 56.02,
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0,
        totalThinkingTokens: 0,
      },
    },
    costByWorkflowRunId: { wf_abc: { [localDateKey()]: 12.5 } },
    qualityProxy: { ...ZERO_QUALITY_PROXY_COUNTS },
    antiPatterns: [],
    taskCount: 1,
    taskSuccessRate: null,
    toolSuccessRate: null,
    contextCompressions: 0,
    agentSpawns: 1,
    userMessages: 0,
    assistantMessages: 0,
    userCorrections: 0,
    outcome: 'completed',
    ...overrides,
  };
}

describe('api-handler Spend Today for the live session', () => {
  const NOON = new Date(2026, 9, 29, 12, 0, 0).getTime();
  const TODAY_KEY = localDateKey(NOON);
  const YESTERDAY_KEY = localDateKey(NOON - 86_400_000);
  const DAY_START = localStartOfDay(NOON);
  const HOUR = 3_600_000;
  const LIVE_SID = 'live-1';

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOON,
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function makeCheckpoint(overrides?: Partial<FullSessionSummary>): FullSessionSummary {
    return makeSummary({
      sessionId: LIVE_SID,
      startTime: DAY_START + HOUR,
      endTime: NOON - 60_000,
      estimatedCostUsd: 5,
      subagentCostUsd: 2,
      costByDayUsd: { [TODAY_KEY]: 5 },
      subagentCostByDayUsd: { [TODAY_KEY]: 2 },
      tokensCacheRead: 0,
      timeline: [],
      ...overrides,
    });
  }

  function makeLiveTracker(checkpoint: FullSessionSummary | null): CostTracker {
    const tracker = new CostTracker();
    if (checkpoint) tracker.seedFromPersisted(buildCostTrackerSeed(checkpoint));
    return tracker;
  }

  type AggregatePayload = {
    totalCostUsd: number;
    subagentUsd: number;
    forecastEndOfDayUsd: number | null;
    cacheHealth: { totalCacheReadTokens: number };
  };

  async function getAggregate(
    checkpoint: FullSessionSummary,
    costTracker: CostTracker,
    buffer: readonly { readonly [key: string]: unknown }[] = [],
    sessionStartTime = DAY_START + HOUR,
  ): Promise<AggregatePayload> {
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => buffer },
      sessionStore: {
        // loadTodaySessions filters by start-date file name, so a session that
        // started yesterday is only visible to the overlapping loader.
        loadTodaySessions: () => (checkpoint.startTime >= DAY_START ? [checkpoint] : []),
        loadSessionsOverlappingToday: () => [checkpoint],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
      sessionTracker: {
        getMetrics: () => ({ sessionId: LIVE_SID, sessionStartTime }),
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionTracker'],
      costTracker,
    });
    const req = { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    return JSON.parse(body()) as AggregatePayload;
  }

  it('counts a seeded live session with a checkpoint once', async () => {
    const checkpoint = makeCheckpoint();
    const parsed = await getAggregate(checkpoint, makeLiveTracker(checkpoint));
    expect(parsed.totalCostUsd).toBeCloseTo(5, 6);
    expect(parsed.subagentUsd).toBeCloseTo(2, 6);
  });

  it('keeps the checkpoint cost when the live tracker was never seeded', async () => {
    const parsed = await getAggregate(makeCheckpoint(), makeLiveTracker(null));
    expect(parsed.totalCostUsd).toBeCloseTo(5, 6);
    expect(parsed.subagentUsd).toBeCloseTo(2, 6);
  });

  it('takes the larger of checkpoint and live cost instead of summing them', async () => {
    const tracker = makeLiveTracker(null);
    tracker.recordTokenUsage(
      makeUsage({ inputTokens: 2_000_000, outputTokens: 200_000, totalTokens: 2_200_000 }),
      'claude-sonnet-4',
      { timestampMs: NOON - 60_000 },
    );
    const liveCost = tracker.getCostForDay(TODAY_KEY);
    expect(liveCost).toBeGreaterThan(5);
    const parsed = await getAggregate(makeCheckpoint(), tracker);
    expect(parsed.totalCostUsd).toBeCloseTo(liveCost, 3);
  });

  it('adds undrained buffer cache tokens to the live total once', async () => {
    const checkpoint = makeCheckpoint({ tokensCacheRead: 1000 });
    const parsed = await getAggregate(checkpoint, makeLiveTracker(checkpoint), [
      { mode: 'token', sessionId: LIVE_SID, timestamp: NOON - 1000, cacheReadTokens: 500 },
    ]);
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(1500);
  });

  it('keeps the checkpoint cache totals when the live tracker was never seeded', async () => {
    const checkpoint = makeCheckpoint({ tokensCacheRead: 1000, tokensCacheCreation: 400 });
    const parsed = await getAggregate(checkpoint, makeLiveTracker(null));
    expect(parsed.cacheHealth.totalCacheReadTokens).toBe(1000);
  });

  it('anchors the forecast at the checkpoint first activity today for a cross-midnight live session', async () => {
    const checkpoint = makeCheckpoint({
      startTime: DAY_START - 2 * HOUR,
      costByDayUsd: { [YESTERDAY_KEY]: 3, [TODAY_KEY]: 5 },
      estimatedCostUsd: 8,
      timeline: [
        { timestamp: DAY_START - HOUR, durationMs: null, toolName: 'Read', success: true },
        { timestamp: DAY_START + HOUR, durationMs: null, toolName: 'Read', success: true },
      ],
    });
    const parsed = await getAggregate(
      checkpoint,
      makeLiveTracker(checkpoint),
      [],
      DAY_START - 2 * HOUR,
    );
    expect(parsed.forecastEndOfDayUsd).not.toBeNull();
  });
});

describe('api-handler Today aggregate git identity reuse', () => {
  const originalPath = process.env.PATH;
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-964-')));
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const installGitCounter = (): string => {
    const realGit = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();
    const binDir = path.join(root, 'bin');
    const logFile = path.join(root, 'git-calls.log');
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, 'git'),
      `#!/bin/sh\necho call >> "${logFile}"\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
    return logFile;
  };

  const gitCallCount = (logFile: string): number =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf-8').split('\n').filter(Boolean).length
      : 0;

  it('does not re-spawn git for a known repo on the next recompute', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
    spawnSync('git', ['init', '-q'], { cwd: repo, env, stdio: 'ignore' });

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const handler = createApiHandler({
      localStore: { peekAllBuffers: () => [] },
      sessionStore: {
        loadTodaySessions: () => [
          {
            sessionId: 'in-progress',
            timeline: [
              {
                timestamp: startOfDay.getTime() + 60_000,
                durationMs: 100,
                toolName: 'Bash',
                success: true,
                command: 'ls',
                cwd: repo,
              },
            ],
          },
        ],
        listSessions: () => [],
        loadSession: () => null,
      } as unknown as Parameters<typeof createApiHandler>[0]['sessionStore'],
    });
    const logFile = installGitCounter();
    const request = async (): Promise<number> => {
      const { res, status } = fakeRes();
      await handler(
        { method: 'GET', url: '/api/sessions/today/aggregate' } as IncomingMessage,
        res,
      );
      return status();
    };

    expect(await request()).toBe(200);
    const afterFirst = gitCallCount(logFile);
    expect(afterFirst).toBeGreaterThan(0);

    const realNow = Date.now;
    Date.now = () => realNow() + 5_001;
    try {
      expect(await request()).toBe(200);
    } finally {
      Date.now = realNow;
    }
    expect(gitCallCount(logFile)).toBe(afterFirst);
  });
});

describe('api-handler GET /api/artifacts', () => {
  const group = {
    key: '/work/repo/.git',
    kind: 'repo' as const,
    label: 'acme/repo',
    lastWrittenAt: 1_000,
    artifacts: [],
  };

  it('returns 503 when the artifact index is not wired', async () => {
    const handler = createApiHandler({});
    const { res, status, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/artifacts' } as IncomingMessage, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'artifactIndex' });
  });

  it('passes the index groups through', async () => {
    const handler = createApiHandler({
      artifactIndex: { list: () => [group], find: () => null },
    });
    const { res, status, body } = fakeRes();
    await handler({ method: 'GET', url: '/api/artifacts' } as IncomingMessage, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ groups: [group] });
  });
});

describe('api-handler GET /api/artifacts/view', () => {
  function viewReq(url: string): IncomingMessage {
    return { method: 'GET', url } as IncomingMessage;
  }

  it('returns 503 when the artifact index is not wired', async () => {
    const handler = createApiHandler({});
    const { res, status, body } = fakeRes();
    await handler(viewReq('/api/artifacts/view?path=/a.html'), res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'artifactIndex' });
  });

  it('returns 400 when the path parameter is missing', async () => {
    const find = jest.fn((_p: string) => null);
    const handler = createApiHandler({ artifactIndex: { list: () => [], find } });
    const { res, status, body } = fakeRes();
    await handler(viewReq('/api/artifacts/view'), res);
    expect(status()).toBe(400);
    expect(JSON.parse(body())).toEqual({ error: 'bad_request' });
    expect(find).not.toHaveBeenCalled();
  });

  it('returns 404 for a path the index did not return, without reading it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-view-'));
    try {
      const secretPath = path.join(dir, 'secret.html');
      fs.writeFileSync(secretPath, 'SECRET-BODY');
      const find = jest.fn((_p: string) => null);
      const handler = createApiHandler({ artifactIndex: { list: () => [], find } });
      const { res, status, body } = fakeRes();
      await handler(viewReq(`/api/artifacts/view?path=${encodeURIComponent(secretPath)}`), res);
      expect(find).toHaveBeenCalledWith(secretPath);
      expect(status()).toBe(404);
      expect(JSON.parse(body())).toEqual({ error: 'not_found' });
      expect(body()).not.toContain('SECRET-BODY');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 413 for an indexed file over the size cap without reading it', async () => {
    const find = jest.fn((_p: string) => ({
      path: '/big/report.html',
      name: 'report.html',
      relativePath: 'report.html',
      worktreeLabel: null,
      sessionIds: [],
      firstWrittenAt: 1,
      lastWrittenAt: 1,
      writeCount: 1,
      sizeBytes: 21 * 1024 * 1024,
    }));
    const handler = createApiHandler({ artifactIndex: { list: () => [], find } });
    const { res, status, body } = fakeRes();
    await handler(viewReq('/api/artifacts/view?path=/big/report.html'), res);
    expect(status()).toBe(413);
    expect(JSON.parse(body())).toEqual({ error: 'too_large' });
  });

  it('serves an indexed file with a sandboxed CSP and no same-origin grant', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-view-'));
    try {
      const file = path.join(dir, 'report.html');
      fs.writeFileSync(file, '<h1>report</h1>');
      const entry = {
        path: file,
        name: 'report.html',
        relativePath: 'report.html',
        worktreeLabel: null,
        sessionIds: [],
        firstWrittenAt: 1,
        lastWrittenAt: 1,
        writeCount: 1,
        sizeBytes: 15,
      };
      const handler = createApiHandler({
        artifactIndex: { list: () => [], find: (p: string) => (p === file ? entry : null) },
      });
      const { res, status, body, headers } = fakeRes();
      await handler(viewReq(`/api/artifacts/view?path=${encodeURIComponent(file)}`), res);
      expect(status()).toBe(200);
      expect(body()).toBe('<h1>report</h1>');
      expect(headers()['content-type']).toBe('text/html; charset=utf-8');
      expect(headers()['content-length']).toBe('15');
      const csp = headers()['content-security-policy'] ?? '';
      expect(csp).toContain('sandbox');
      expect(csp).toContain('allow-scripts');
      expect(csp).not.toContain('allow-same-origin');
      expect(headers()['x-content-type-options']).toBe('nosniff');
      expect(headers()['referrer-policy']).toBe('no-referrer');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api-handler reported spend settings', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeConfigFilePath(initial: Record<string, unknown> = {}): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-reported-spend-test-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'config.json');
    fs.writeFileSync(filePath, JSON.stringify(initial, null, 2));
    return filePath;
  }

  const config = {
    personalAlertThresholds: {},
    secretSources: {},
    tiers: [],
  } as unknown as NonNullable<Parameters<typeof createApiHandler>[0]['config']>;

  async function call(
    handler: ReturnType<typeof createApiHandler>,
    method: 'GET' | 'PATCH',
    url: string,
    bodyObj?: unknown,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const readable = Readable.from(
      bodyObj === undefined ? [] : [Buffer.from(JSON.stringify(bodyObj))],
    );
    const req = readable as unknown as IncomingMessage;
    req.method = method;
    req.url = url;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    return { status: status(), json: JSON.parse(body()) as Record<string, unknown> };
  }

  const saved = (configFilePath: string): unknown =>
    (JSON.parse(fs.readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>).reportedSpend;

  it('stamps asOf from the server clock on save and returns it from GET', async () => {
    const configFilePath = makeConfigFilePath({ developer: 'kept' });
    const handler = createApiHandler({ configFilePath, config });
    const before = Date.now();

    const patch = await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'daily', amountUsd: 42.5 },
    });
    const after = Date.now();

    expect(patch.status).toBe(200);
    expect(patch.json).toEqual({ ok: true, restartRequired: false });
    const stored = saved(configFilePath) as Array<{
      periodKind: string;
      amountUsd: number;
      asOf: string;
    }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ periodKind: 'daily', amountUsd: 42.5 });
    expect(Date.parse(stored[0]!.asOf)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(stored[0]!.asOf)).toBeLessThanOrEqual(after);
    expect(JSON.parse(fs.readFileSync(configFilePath, 'utf-8')).developer).toBe('kept');

    const get = await call(handler, 'GET', '/api/settings');
    expect(get.json.reportedSpend).toEqual(stored.map((e) => ({ ...e, source: 'manual' })));
  });

  it('keeps the daily and weekly values separate and replaces one on a second save', async () => {
    const configFilePath = makeConfigFilePath();
    const handler = createApiHandler({ configFilePath, config });

    await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'daily', amountUsd: 1 },
    });
    await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'weekly', amountUsd: 9 },
    });
    await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'daily', amountUsd: 2 },
    });

    const stored = saved(configFilePath) as Array<{ periodKind: string; amountUsd: number }>;
    expect(stored.map((e) => [e.periodKind, e.amountUsd]).sort()).toEqual([
      ['daily', 2],
      ['weekly', 9],
    ]);
  });

  it.each([
    ['a negative amount', { periodKind: 'daily', amountUsd: -1 }],
    ['a string amount', { periodKind: 'daily', amountUsd: '5' }],
    ['an amount above the bound', { periodKind: 'daily', amountUsd: 1e12 }],
    ['an unknown period', { periodKind: 'monthly', amountUsd: 5 }],
    ['a client-supplied asOf', { periodKind: 'daily', amountUsd: 5, asOf: '2020-01-01T00:00:00Z' }],
  ])('rejects %s and writes nothing', async (_name, reportedSpend) => {
    const configFilePath = makeConfigFilePath({ developer: 'kept' });
    const handler = createApiHandler({ configFilePath, config });

    const { status, json } = await call(handler, 'PATCH', '/api/settings', { reportedSpend });

    expect(status).toBe(400);
    expect(json.error).toBe('validation_failed');
    expect(saved(configFilePath)).toBeUndefined();
  });

  it('clears one period with a null amount and leaves the other', async () => {
    const configFilePath = makeConfigFilePath();
    const handler = createApiHandler({ configFilePath, config });
    await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'daily', amountUsd: 1 },
    });
    await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'weekly', amountUsd: 9 },
    });

    const cleared = await call(handler, 'PATCH', '/api/settings', {
      reportedSpend: { periodKind: 'daily', amountUsd: null },
    });

    expect(cleared.status).toBe(200);
    const get = await call(handler, 'GET', '/api/settings');
    expect(get.json.reportedSpend).toEqual([
      expect.objectContaining({ periodKind: 'weekly', amountUsd: 9 }),
    ]);
  });

  it('ignores malformed stored entries when reading settings', async () => {
    const configFilePath = makeConfigFilePath({
      reportedSpend: [
        { periodKind: 'daily', amountUsd: 'x', asOf: '2026-01-01T00:00:00Z' },
        { periodKind: 'weekly', amountUsd: 3, asOf: 'not a date' },
        { periodKind: 'daily', amountUsd: 4, asOf: '2026-01-01T00:00:00Z' },
      ],
    });
    const handler = createApiHandler({ configFilePath, config });

    const get = await call(handler, 'GET', '/api/settings');

    expect(get.json.reportedSpend).toEqual([
      { periodKind: 'daily', amountUsd: 4, asOf: '2026-01-01T00:00:00Z', source: 'manual' },
    ]);
  });

  function writeSpendFile(configFilePath: string, contents: string): string {
    const filePath = path.join(path.dirname(configFilePath), 'org-spend.json');
    fs.writeFileSync(filePath, contents);
    return filePath;
  }

  it('shows a file entry with its own asOf in place of the typed-in one for that period', async () => {
    const configFilePath = makeConfigFilePath({
      reportedSpend: [
        { periodKind: 'daily', amountUsd: 1, asOf: '2026-11-20T08:00:00.000Z' },
        { periodKind: 'weekly', amountUsd: 2, asOf: '2026-11-20T08:00:00.000Z' },
      ],
    });
    const spendFile = writeSpendFile(
      configFilePath,
      JSON.stringify({
        reportedSpend: [
          { periodKind: 'daily', amountUsd: 412.5, asOf: '2020-01-02T03:04:05.000Z' },
        ],
      }),
    );
    fs.writeFileSync(
      configFilePath,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(configFilePath, 'utf-8')),
        reportedSpendFile: spendFile,
      }),
    );
    const handler = createApiHandler({ configFilePath, config });

    const get = await call(handler, 'GET', '/api/settings');

    expect(get.status).toBe(200);
    expect(get.json.reportedSpend).toEqual([
      { periodKind: 'weekly', amountUsd: 2, asOf: '2026-11-20T08:00:00.000Z', source: 'manual' },
      { periodKind: 'daily', amountUsd: 412.5, asOf: '2020-01-02T03:04:05.000Z', source: 'file' },
    ]);
    expect(get.json.reportedSpendFile).toBe(spendFile);
    expect(get.json.reportedSpendFileError).toBeNull();
  });

  it.each([
    ['missing', null, 'was not found'],
    ['malformed', '{"reportedSpend":', 'is not valid JSON'],
    ['oversized', ' '.repeat(64 * 1024 + 1), 'is larger than 64 KiB'],
    ['wrong-shape', '[]', 'must be an object with a reportedSpend array'],
  ])(
    'keeps the typed-in values and reports a %s file with a 200',
    async (_name, contents, error) => {
      const manual = { periodKind: 'daily', amountUsd: 7, asOf: '2026-11-20T08:00:00.000Z' };
      const configFilePath = makeConfigFilePath({ reportedSpend: [manual] });
      const spendFile =
        contents === null
          ? path.join(path.dirname(configFilePath), 'absent.json')
          : writeSpendFile(configFilePath, contents);
      fs.writeFileSync(
        configFilePath,
        JSON.stringify({ reportedSpend: [manual], reportedSpendFile: spendFile }),
      );
      const handler = createApiHandler({ configFilePath, config });

      const get = await call(handler, 'GET', '/api/settings');

      expect(get.status).toBe(200);
      expect(get.json.reportedSpend).toEqual([{ ...manual, source: 'manual' }]);
      expect(get.json.reportedSpendFileError).toBe(error);
    },
  );

  it('reports no file and no error when reportedSpendFile is unset', async () => {
    const handler = createApiHandler({ configFilePath: makeConfigFilePath(), config });

    const get = await call(handler, 'GET', '/api/settings');

    expect(get.json.reportedSpendFile).toBeNull();
    expect(get.json.reportedSpendFileError).toBeNull();
  });

  it('refuses to set reportedSpendFile and leaves config.json unchanged', async () => {
    const configFilePath = makeConfigFilePath({ developer: 'kept', reportedSpendFile: '/a.json' });
    const before = fs.readFileSync(configFilePath, 'utf-8');
    const handler = createApiHandler({ configFilePath, config });

    for (const body of [
      { reportedSpendFile: '/etc/passwd' },
      { reportedSpendFile: null },
      { developer: 'changed', reportedSpendFile: '/b.json' },
    ]) {
      const { status, json } = await call(handler, 'PATCH', '/api/settings', body);
      expect(status).toBe(400);
      expect(json.errors).toEqual(['reportedSpendFile can only be set in the config file']);
    }
    expect(fs.readFileSync(configFilePath, 'utf-8')).toBe(before);
  });

  it('feeds the budget tracker nothing from a reported spend file', async () => {
    const configFilePath = makeConfigFilePath({ dailyBudgetUsd: 10 });
    const spendFile = writeSpendFile(
      configFilePath,
      JSON.stringify({
        reportedSpend: [{ periodKind: 'daily', amountUsd: 500, asOf: new Date().toISOString() }],
      }),
    );
    fs.writeFileSync(
      configFilePath,
      JSON.stringify({ dailyBudgetUsd: 10, reportedSpendFile: spendFile }),
    );
    const budgetTracker = new BudgetTracker({
      sessionBudgetUsd: null,
      dailyBudgetUsd: 10,
      weeklyBudgetUsd: null,
    });
    budgetTracker.updateCost(0, 6, 6);
    const updateCost = jest.spyOn(budgetTracker, 'updateCost');
    const handler = createApiHandler({ configFilePath, config, budgetTracker });
    const before = await call(handler, 'GET', '/api/budget');

    const settings = await call(handler, 'GET', '/api/settings');
    const after = await call(handler, 'GET', '/api/budget');

    expect(settings.json.reportedSpend).toEqual([expect.objectContaining({ source: 'file' })]);
    expect(updateCost).not.toHaveBeenCalled();
    expect(after.json).toEqual(before.json);
    expect((after.json.daily as { spentUsd: number }).spentUsd).toBe(6);
  });

  it('feeds the budget tracker nothing and leaves its status and alerts unchanged', async () => {
    const configFilePath = makeConfigFilePath({ dailyBudgetUsd: 10, weeklyBudgetUsd: 20 });
    const withoutReported = (): Record<string, unknown> => {
      const { reportedSpend: _reported, ...rest } = JSON.parse(
        fs.readFileSync(configFilePath, 'utf-8'),
      ) as Record<string, unknown>;
      return rest;
    };
    const diskBefore = withoutReported();
    const thresholds: unknown[] = [];
    const budgetTracker = new BudgetTracker({
      sessionBudgetUsd: null,
      dailyBudgetUsd: 10,
      weeklyBudgetUsd: 20,
      onThreshold: (event) => thresholds.push(event),
    });
    budgetTracker.updateCost(0, 6, 6);
    const fired = thresholds.length;
    const updateCost = jest.spyOn(budgetTracker, 'updateCost');
    const handler = createApiHandler({ configFilePath, config, budgetTracker });
    const before = await call(handler, 'GET', '/api/budget');

    for (const periodKind of ['daily', 'weekly'] as const) {
      const saved = await call(handler, 'PATCH', '/api/settings', {
        reportedSpend: { periodKind, amountUsd: 500 },
      });
      expect(saved.status).toBe(200);
    }
    const after = await call(handler, 'GET', '/api/budget');

    expect(updateCost).not.toHaveBeenCalled();
    expect(thresholds).toHaveLength(fired);
    expect(after.json).toEqual(before.json);
    expect((after.json.daily as { spentUsd: number }).spentUsd).toBe(6);
    expect((after.json.alerts as unknown[]).length).toBe(1);
    expect(withoutReported()).toEqual(diskBefore);
  });
});

describe('api-handler GET /api/task-completion', () => {
  function completedTask(durationMs: number, toolCallCount: number): AiCodingTask {
    return { durationMs, toolCallCount } as unknown as AiCodingTask;
  }

  it('returns 503 when taskCompletionTracker is missing', async () => {
    const handler = createApiHandler({});
    const req = { method: 'GET', url: '/api/task-completion' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(503);
    expect(JSON.parse(body())).toEqual({ error: 'unavailable', what: 'taskCompletionTracker' });
  });

  it('returns the same numbers as the get_task_completion_rate MCP tool for the same tracker state', async () => {
    const tracker = new TaskCompletionTracker();
    tracker.recordTask(completedTask(60_000, 10));
    tracker.recordTask(completedTask(180_000, 4));
    const handler = createApiHandler({ taskCompletionTracker: tracker });
    const req = { method: 'GET', url: '/api/task-completion' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    const mcpText = handleGetTaskCompletionRate(tracker).content[0].text;
    expect(JSON.parse(body())).toEqual(JSON.parse(mcpText));
    expect(JSON.parse(body())).toEqual({
      completedTasks: 2,
      avgTaskDurationMs: 120_000,
      avgToolCallsPerTask: 7,
    });
  });

  it('reports null averages when no task has completed', async () => {
    const handler = createApiHandler({ taskCompletionTracker: new TaskCompletionTracker() });
    const req = { method: 'GET', url: '/api/task-completion' } as IncomingMessage;
    const { res, status, body } = fakeRes();
    await handler(req, res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({
      completedTasks: 0,
      avgTaskDurationMs: null,
      avgToolCallsPerTask: null,
    });
  });
});

describe('api-handler PATCH /api/settings usageReports', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    setActiveUsageReports(undefined);
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeHandler(): ReturnType<typeof createApiHandler> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-usage-reports-patch-'));
    tmpDirs.push(dir);
    const configFilePath = path.join(dir, 'config.json');
    fs.writeFileSync(configFilePath, '{}');
    return createApiHandler({ configFilePath });
  }

  function makeSink(canAsk: boolean): UsageReportsSink & { answer: jest.Mock } {
    return {
      recordPageLoad: () => undefined,
      recordLiveConnection: () => undefined,
      status: () => ({ enabled: false, reason: canAsk ? 'unasked' : 'high_security' }),
      describe: () => 'not set',
      canAsk: () => canAsk,
      answer: jest.fn(),
      preview: () => ({}) as ReturnType<UsageReportsSink['preview']>,
    };
  }

  async function patch(
    handler: ReturnType<typeof createApiHandler>,
    usageReports: unknown,
    secFetchSite?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const req = Readable.from([
      Buffer.from(JSON.stringify({ usageReports })),
    ]) as unknown as IncomingMessage;
    req.method = 'PATCH';
    req.url = '/api/settings';
    req.headers = secFetchSite ? { 'sec-fetch-site': secFetchSite } : {};
    const { res, status, body } = fakeRes();
    await handler(req, res);
    return { status: status(), json: JSON.parse(body()) as Record<string, unknown> };
  }

  it('rejects a value other than yes, no or dismissed', async () => {
    const sink = makeSink(true);
    setActiveUsageReports(sink);
    expect((await patch(makeHandler(), 'maybe', 'same-origin')).status).toBe(400);
    expect(sink.answer).not.toHaveBeenCalled();
  });

  it('takes a yes only from the dashboard page itself', async () => {
    const sink = makeSink(true);
    setActiveUsageReports(sink);
    expect((await patch(makeHandler(), 'yes', 'cross-site')).status).toBe(403);
    expect((await patch(makeHandler(), 'yes')).status).toBe(403);
    expect(sink.answer).not.toHaveBeenCalled();
  });

  it('records the answer while one is being asked for', async () => {
    const sink = makeSink(true);
    setActiveUsageReports(sink);
    const { status, json } = await patch(makeHandler(), 'yes', 'same-origin');
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, restartRequired: false });
    expect(sink.answer).toHaveBeenCalledWith('yes', 'dashboard_banner');
  });

  it.each(['yes', 'no', 'dismissed'])(
    'stores no %s once the setting is already decided',
    async (answer) => {
      const sink = makeSink(false);
      setActiveUsageReports(sink);
      const { status } = await patch(makeHandler(), answer, 'same-origin');
      expect(status).toBe(409);
      expect(sink.answer).not.toHaveBeenCalled();
    },
  );
});
