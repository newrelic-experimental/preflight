import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { saveAsWriter } from '../__test-utils__/save-as-writer.js';
import { localDateKey } from '../lib/date.js';
import { SessionStore, deserializeFullSessionSummary } from '../storage/session-store.js';
import { checkUnpricedModels } from './diagnostics.js';

const DAY_MS = 86_400_000;

describe('checkUnpricedModels on a real session store', () => {
  let dir: string;
  let store: SessionStore;

  // Every file is written just now, so only its days date a session's calls.
  function save(sessionId: string, callsByDaysAgo: Array<[daysAgo: number, calls: number]>): void {
    const at = (daysAgo: number): number => Date.now() - daysAgo * DAY_MS;
    const usage = (calls: number) => ({ 'acme-gateway-x': { calls, tokens: calls } });
    const total = callsByDaysAgo.reduce((sum, [, calls]) => sum + calls, 0);
    saveAsWriter(
      store,
      deserializeFullSessionSummary({
        sessionId,
        startTime: at(callsByDaysAgo[0]![0]),
        endTime: at(callsByDaysAgo.at(-1)![0]),
        toolCallCount: total,
        unpricedByModel: usage(total),
        unpricedByDay: Object.fromEntries(
          callsByDaysAgo.map(([daysAgo, calls]) => [localDateKey(at(daysAgo)), usage(calls)]),
        ),
      } as Parameters<typeof deserializeFullSessionSummary>[0]),
    );
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unpriced-resumed-'));
    store = new SessionStore({ storagePath: dir });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("counts a resumed session's calls in the window and none before it", () => {
    save('resumed', [
      [20, 5],
      [2, 2],
    ]);
    save('old', [[20, 4]]);
    save('fresh', [[1, 1]]);

    expect(checkUnpricedModels(dir).detail).toContain(': acme-gateway-x (3 calls).');
  });
});
