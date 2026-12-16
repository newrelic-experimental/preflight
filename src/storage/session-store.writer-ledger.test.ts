import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { localDateKey } from '../lib/date.js';
import { UsageLedger, type UsageEntry } from '../metrics/usage-ledger.js';
import {
  SessionStore,
  costFieldsOfLedger,
  deserializeFullSessionSummary,
  mergeSummaries,
  type FullSessionSummary,
} from './session-store.js';
import { WRITERS_DIR } from './session-writers.js';

const SID = 'ledger-shared-1';
const START = Date.parse('2026-03-01T10:00:00Z');
const DAY = localDateKey(START);
const DAY_MS = 86_400_000;

let storagePath: string;
let store: SessionStore;

beforeEach(() => {
  storagePath = mkdtempSync(join(tmpdir(), 'writer-ledger-'));
  store = new SessionStore({ storagePath });
});

afterEach(() => {
  rmSync(storagePath, { recursive: true, force: true });
});

function call(id: string, costUsd: number, fields: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id,
    provisional: false,
    replaces: true,
    ts: START,
    day: DAY,
    model: 'claude-sonnet-4-5',
    inputTokens: 100,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd,
    cacheSavingsUsd: 0,
    ...fields,
  };
}

/** A writer's share: one tool call per id in `tools`, and the cost of `calls`. */
function share(
  tools: readonly string[],
  calls: readonly UsageEntry[],
  start = START,
): FullSessionSummary {
  const ledger = new UsageLedger();
  for (const c of calls) ledger.insert(c);
  return {
    ...deserializeFullSessionSummary({
      sessionId: SID,
      startTime: start,
      endTime: start + 1000,
      toolCallCount: tools.length,
      toolBreakdown: { Read: tools.length },
      timeline: tools.map((toolUseId, i) => ({
        toolUseId,
        toolName: 'Read',
        timestamp: start + i,
        durationMs: 1,
        success: true,
      })),
    } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]),
    ...costFieldsOfLedger(ledger, false),
  };
}

function preLedger(tools: readonly string[], usd: number, start = START): FullSessionSummary {
  return {
    ...share(tools, [], start),
    estimatedCostUsd: usd,
    costByDayUsd: { [DAY]: usd },
    tokensInput: 100 * usd,
    usageLedger: undefined,
  };
}

function writeIndex(s: FullSessionSummary): void {
  const dir = join(storagePath, 'sessions');
  mkdirSync(dir, { recursive: true });
  const name = `${localDateKey(s.startTime)}_${s.sessionId}.json`;
  writeFileSync(join(dir, name), JSON.stringify(s, null, 2));
}

function saveAsOlderBuild(s: FullSessionSummary): void {
  const existing = store.loadSession(SID);
  writeIndex(existing ? mergeSummaries(existing, s) : s);
}

const totals = (s: FullSessionSummary | null) => ({
  calls: s?.toolCallCount,
  usd: s?.estimatedCostUsd,
  input: s?.tokensInput,
  byDay: s?.costByDayUsd,
});

describe('writer files that carry usage ledgers', () => {
  it('count an API call two writers both hold once', () => {
    store.writer('engine').save({
      summary: share(['t1'], [call('msg_1', 1), call('msg_2', 2)]),
      retracted: false,
    });
    store.writer('engine').save({
      summary: share(['t2'], [call('msg_2', 2), call('msg_3', 4)]),
      retracted: false,
    });

    expect(totals(store.loadSession(SID))).toEqual({
      calls: 2,
      usd: 7,
      input: 300,
      byDay: { [DAY]: 7 },
    });
  });

  it('keep a file an older build saved without a timeline or a ledger under the sum', () => {
    writeIndex(share(['t1'], [call('msg_1', 1)]));
    writeIndex(preLedger([], 0.5, START + DAY_MS));

    expect(store.loadSession(SID)?.estimatedCostUsd).toBe(1);
  });

  it('add three split files, a pre-ledger one between two with ledgers', () => {
    const third = START + 2 * DAY_MS;
    writeIndex(share(['t1'], [call('msg_1', 1)]));
    writeIndex(preLedger(['t2'], 0.5, START + DAY_MS));
    const olderBuildSaveOnPreLedger = mergeSummaries(
      preLedger(['p3'], 1, third),
      share(['t3'], [call('msg_2', 2, { ts: third + 5000 })], third),
    );
    writeIndex(olderBuildSaveOnPreLedger);

    expect(store.loadSession(SID)?.estimatedCostUsd).toBe(4.5);
  });

  it('retire one writer estimate with another writer report that replays history', () => {
    store.writer('engine').save({
      summary: share(['t1'], [call('est:a:1', 1, { provisional: true, replaces: false })]),
      retracted: false,
    });
    store.writer('engine').save({
      summary: share(['t2'], [call('msg_1', 2, { ts: START + 10 })]),
      retracted: false,
    });

    expect(store.loadSession(SID)?.estimatedCostUsd).toBe(2);
  });

  it('count a call once when a rollup saves the index on top of a writer that holds it', () => {
    const writer = store.writer('engine');
    writer.save({ summary: share(['t1'], [call('msg_1', 1), call('msg_2', 2)]), retracted: false });
    saveAsOlderBuild(share(['t2'], [call('msg_2', 2), call('msg_3', 4)]));
    expect(store.loadSession(SID)?.estimatedCostUsd).toBe(7);

    // The next writer save captures that index; the capture keeps its ledger.
    writer.save({
      summary: share(['t1'], [call('msg_1', 1), call('msg_2', 2), call('msg_4', 8)]),
      retracted: false,
    });
    expect(totals(store.loadSession(SID))).toEqual({
      calls: 2,
      usd: 15,
      input: 400,
      byDay: { [DAY]: 15 },
    });
  });

  it('count a writer file saved without a ledger once beside an index saved on top of it', () => {
    saveAsOlderBuild(share(['p0'], [call('msg_0', 0.25)]));
    const dir = join(storagePath, 'sessions', WRITERS_DIR, SID);
    mkdirSync(dir, { recursive: true });
    const plain = { ...share(['w1'], []), estimatedCostUsd: 0.5, tokensInput: 500 };
    writeFileSync(
      join(dir, 'other.1.a.b.json'),
      JSON.stringify({
        version: 1,
        retracted: false,
        summary: { ...plain, usageLedger: undefined },
      }),
    );
    // The index saved on top of that file holds its spend in the ledger's base.
    saveAsOlderBuild(share(['r1'], [call('msg_1', 1, { ts: START + 5000 })]));
    store.writer('engine').save({ summary: share(['e1'], [call('msg_2', 2)]), retracted: false });

    expect(store.loadSession(SID)?.estimatedCostUsd).toBeCloseTo(3.75, 12);
    expect(store.loadSession(SID)?.tokensInput).toBe(800);
  });

  it('add an index an older build saved without a ledger', () => {
    saveAsOlderBuild(preLedger(['p1', 'p2'], 0.5));
    store.writer('engine').save({
      summary: share(['a1'], [call('msg_1', 1, { ts: START + 5000 })], START + 5000),
      retracted: false,
    });

    expect(totals(store.loadSession(SID))).toEqual({
      calls: 3,
      usd: 1.5,
      input: 150,
      byDay: { [DAY]: 1.5 },
    });
  });
});

describe('merging new calls into a file an older build saved without a ledger', () => {
  const older = (): FullSessionSummary => preLedger(['p1'], 0.5);

  it('treats a call before its last save, on a day it spent on, as possibly in it', () => {
    saveAsOlderBuild(older());
    saveAsOlderBuild(share(['p1'], [call('msg_1', 0.2, { ts: START + 500 })]));

    expect(store.loadSession(SID)?.estimatedCostUsd).toBeCloseTo(0.5, 12);
  });

  it('adds a call on a day it spent nothing on', () => {
    saveAsOlderBuild(older());
    saveAsOlderBuild(share(['p1'], [call('msg_1', 0.2, { ts: START + 500, day: '2026-02-27' })]));

    expect(store.loadSession(SID)?.estimatedCostUsd).toBeCloseTo(0.7, 12);
  });

  it('adds a call recorded late when all its spend is in its day buckets', () => {
    saveAsOlderBuild(older());
    saveAsOlderBuild(share(['p1'], [call('msg_late', 1, { ts: START - 100, day: null })]));

    expect(store.loadSession(SID)?.estimatedCostUsd).toBeCloseTo(1.5, 12);
  });
});
