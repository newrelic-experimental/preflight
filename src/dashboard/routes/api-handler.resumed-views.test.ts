import { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createApiHandler } from './api-handler.js';
import { localDateKey, localStartOfDay } from '../../lib/date.js';
import { GitWorkspaceReporter } from '../../metrics/git-workspace-reporter.js';
import {
  SessionStore,
  deserializeFullSessionSummary,
  type FullSessionSummary,
} from '../../storage/session-store.js';
import type { ReplayTimelineEntry } from '../../storage/types.js';
import { saveAsWriter } from '../../__test-utils__/save-as-writer.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function noonDaysAgo(days: number): number {
  return localStartOfDay(localStartOfDay() - days * DAY_MS + 12 * HOUR_MS) + 12 * HOUR_MS;
}

function commits(sessionId: string, at: number, n: number): ReplayTimelineEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    timestamp: at + i * 60_000,
    toolName: 'Bash',
    toolUseId: `toolu_${sessionId}_${at}_${i}`,
    durationMs: 10,
    success: true,
    command: `git commit -m "change ${i}"`,
    cwd: '/tmp/not-a-real-repo-resumed-views',
  }));
}

function save(store: SessionStore, overrides: Partial<FullSessionSummary>): void {
  const timeline = overrides.timeline ?? [];
  const last = timeline.at(-1)?.timestamp ?? overrides.startTime ?? 0;
  saveAsWriter(
    store,
    deserializeFullSessionSummary({
      endTime: last + 60_000,
      toolCallCount: timeline.length,
      ...overrides,
    } as Parameters<typeof deserializeFullSessionSummary>[0]),
  );
}

async function get(
  deps: Parameters<typeof createApiHandler>[0],
  url: string,
): Promise<Record<string, unknown>> {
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
  await createApiHandler(deps)({ method: 'GET', url } as IncomingMessage, res);
  expect(status).toBe(200);
  return JSON.parse(body) as Record<string, unknown>;
}

describe('git efficiency and activity history count resumed sessions', () => {
  let dir: string;
  let store: SessionStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resumed-views-'));
    store = new SessionStore({ storagePath: dir });
    const started = noonDaysAgo(20);
    // Started 20 days ago with 3 commits, resumed 2 days ago with 2 more.
    save(store, {
      sessionId: 'resumed',
      startTime: started,
      timeline: [...commits('resumed', started, 3), ...commits('resumed', noonDaysAgo(2), 2)],
    });
    // Wholly before the window, though its file was written just now.
    save(store, { sessionId: 'old', startTime: started, timeline: commits('old', started, 1) });
    // No timeline: its calls stay on its start day, before the window.
    save(store, { sessionId: 'old-untimed', startTime: started, toolCallCount: 4 });
    const fresh = noonDaysAgo(1);
    save(store, { sessionId: 'fresh', startTime: fresh, timeline: commits('fresh', fresh, 1) });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("git efficiency counts a resumed session's commits inside the window and none before it", async () => {
    const report = await get(
      { sessionStore: store, gitWorkspaceReporter: new GitWorkspaceReporter() },
      '/api/git-efficiency?window=week',
    );
    expect((report.metrics as { commitCount: number }).commitCount).toBe(3);
  });

  it("activity history counts a resumed session's calls on the days they ran, inside the window only", async () => {
    const report = await get({ sessionStore: store }, '/api/activity-heatmap?view=history&weeks=1');
    const days = report.days as Array<{ date: string; count: number }>;
    expect(days).toHaveLength(8);
    expect(days[0].date).toBe(localDateKey(noonDaysAgo(7)));
    const counts = Object.fromEntries(
      days.filter((d) => d.count > 0).map((d) => [d.date, d.count]),
    );
    expect(counts).toEqual({
      [localDateKey(noonDaysAgo(2))]: 2,
      [localDateKey(noonDaysAgo(1))]: 1,
    });
  });
});
