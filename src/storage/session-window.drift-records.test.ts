import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { saveAsWriter } from '../__test-utils__/save-as-writer.js';
import { SessionStore, deserializeFullSessionSummary } from './session-store.js';
import { loadDriftRecords } from './session-window.js';

const DAY_MS = 86_400_000;

describe('loadDriftRecords', () => {
  let dir: string;
  let store: SessionStore;
  const daysAgo = (n: number): number => Date.now() - n * DAY_MS;

  // Every file is written just now, so only its calls date a session.
  function save(sessionId: string, hash: string | null, ...callTimes: number[]): void {
    saveAsWriter(
      store,
      deserializeFullSessionSummary({
        sessionId,
        startTime: callTimes[0],
        endTime: callTimes.at(-1),
        instructionPromptHash: hash,
        tokensInput: 100,
        toolCallCount: callTimes.length,
        timeline: callTimes.map((timestamp) => ({
          timestamp,
          toolName: 'Read',
          durationMs: null,
          success: true,
        })),
      } as Parameters<typeof deserializeFullSessionSummary>[0]),
    );
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-records-'));
    store = new SessionStore({ storagePath: dir });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('includes a session resumed after `since`, whole, and leaves out one that was not', () => {
    save('resumed', 'hash-resumed', daysAgo(20), daysAgo(2));
    save('old', 'hash-old', daysAgo(20));
    save('fresh', 'hash-fresh', daysAgo(1));
    save('unhashed', null, daysAgo(1));

    const records = loadDriftRecords(store, new Date(daysAgo(7)));
    expect(records.map((r) => [r.promptHash, r.totalTokens]).sort()).toEqual([
      ['hash-fresh', 100],
      ['hash-resumed', 100],
    ]);
  });
});
