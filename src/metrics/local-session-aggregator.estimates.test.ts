import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApiHandler } from '../dashboard/routes/api-handler.js';
import { SessionStore, type FullSessionSummary } from '../storage/session-store.js';
import type { SessionWriter } from '../storage/session-writers.js';
import { CostTracker } from './cost-tracker.js';
import {
  LocalSessionAggregator,
  RepoNameResolver,
  sessionByteEstimator,
} from './local-session-aggregator.js';
import { ToolSelectionScorer } from './tool-selection-scorer.js';

const CONV = '668320d2-2fd8-4888-b33c-2a466fec86e7';
const MODEL = 'claude-sonnet-4-6';

/** Sonnet 4.6's list price of a call whose payloads come to `chars` characters. */
const callUsd = (chars: number): number => ((chars * 2) / 3 / 4) * 3e-6 + (chars / 3 / 4) * 15e-6;

class StubRepoResolver extends RepoNameResolver {
  override resolve(): string | null {
    return null;
  }
}

/** One process: its own aggregator and its own writer file in a shared store. */
interface Process {
  readonly agg: LocalSessionAggregator;
  save(): void;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function storageDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aggregator-estimates-'));
  dirs.push(dir);
  return dir;
}

function startProcess(dir: string, reads?: Pick<SessionStore, 'loadSession'>): Process {
  const store = new SessionStore({ storagePath: dir });
  const agg = new LocalSessionAggregator({
    estimator: sessionByteEstimator(reads ?? store, new CostTracker(), MODEL),
  });
  const writer: SessionWriter = store.writer('aggregator');
  return {
    agg,
    save: () => {
      const rollups = agg.toSummaries({
        developer: 'tester',
        outcome: 'in progress',
        repoResolver: new StubRepoResolver(),
        toolSelectionScorer: new ToolSelectionScorer(),
      });
      // As index.ts saves a rollup: the aggregator learns of each save it made.
      for (const summary of rollups) {
        const saved = writer.save({
          summary: summary as unknown as FullSessionSummary,
          retracted: false,
        });
        if (saved.kind === 'saved') agg.markSaved(String(summary.sessionId));
      }
    },
  };
}

/** A tool call whose payloads come to `chars` characters: input 2/3, output 1/3. */
function toolCall(platform: string, chars: number, timestamp: number) {
  return {
    sessionId: CONV,
    toolName: 'Bash',
    platform,
    timestamp,
    durationMs: 10,
    success: true,
    inputSizeBytes: (chars * 2) / 3,
    outputSizeBytes: chars / 3,
  };
}

function load(dir: string): FullSessionSummary {
  const saved = new SessionStore({ storagePath: dir }).loadSession(CONV);
  if (!saved) throw new Error('session not saved');
  return saved;
}

describe('LocalSessionAggregator byte estimates for Cursor, Devin and Qwen Code', () => {
  const t0 = Date.now() - 60_000;

  it.each(['cursor', 'devin', 'qwen-code'])(
    'saves a %s conversation with its tool calls estimated at 4 characters a token',
    (platform) => {
      const dir = storageDir();
      const dashboard = startProcess(dir);
      dashboard.agg.recordToolCall(toolCall(platform, 6000, t0));
      dashboard.agg.recordToolCall(toolCall(platform, 3000, t0 + 1000));
      dashboard.save();

      const saved = load(dir);
      expect(saved.estimatedCostUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
      expect(saved.tokensInput).toBe(1500);
      expect(saved.tokensOutput).toBe(750);
      expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
      expect(saved.exactTotals?.costUsd).toBe(0);
    },
  );

  it('leaves a Claude Code session to its own engine', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('claude-code', 6000, t0));
    dashboard.save();

    const saved = load(dir);
    expect(saved.estimatedCostUsd).toBeNull();
    expect(saved.byteEstimates).toBeUndefined();
  });

  it('saves no estimate for a call with no payload', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 0, t0));
    dashboard.save();

    expect(load(dir).byteEstimates).toBeUndefined();
  });

  it('keeps recording and estimating when the session store cannot be read', () => {
    const dir = storageDir();
    const unreadable = {
      loadSession: (): never => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    };
    const dashboard = startProcess(dir, unreadable);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    dashboard.save();
    dashboard.agg.recordToolCall(toolCall('cursor', 3000, t0 + 1000));
    dashboard.save();

    const saved = load(dir);
    expect(saved.toolCallCount).toBe(2);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
  });

  it('keeps the estimates before a self-report and estimates nothing after it', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    dashboard.agg.recordTokenUsage(CONV, {
      timestamp: t0 + 1000,
      model: MODEL,
      inputTokens: 2000,
      outputTokens: 100,
      costUsd: 3,
      usageId: 'self-report:1',
      selfReported: true,
    });
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 2000));
    dashboard.save();

    const saved = load(dir);
    expect(saved.estimatedCostUsd).toBeCloseTo(3 + callUsd(6000), 9);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000), 9);
    expect(saved.exactTotals?.costUsd).toBeCloseTo(3, 9);
  });

  it('adds the estimates of two processes that drained one conversation', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    const pendingEngine = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    pendingEngine.agg.recordToolCall(toolCall('cursor', 3000, t0 + 1000));
    dashboard.save();
    pendingEngine.save();
    dashboard.save();

    const saved = load(dir);
    expect(saved.toolCallCount).toBe(2);
    expect(saved.estimatedCostUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
  });

  it('stops estimating at its next save once another process saved a self-report', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    const engine = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    dashboard.save();
    engine.agg.recordTokenUsage(CONV, {
      timestamp: t0 + 1000,
      model: MODEL,
      inputTokens: 2000,
      outputTokens: 100,
      costUsd: 3,
      usageId: 'self-report:1',
      selfReported: true,
    });
    engine.save();
    // Drained before the dashboard's next save, so its gate is still open.
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 2000));
    dashboard.save();
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 3000));
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 4000));
    dashboard.save();

    const saved = load(dir);
    expect(saved.toolCallCount).toBe(4);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(2 * callUsd(6000), 9);
    expect(saved.exactTotals?.costUsd).toBeCloseTo(3, 9);
    expect(saved.estimatedCostUsd).toBeCloseTo(3 + 2 * callUsd(6000), 9);
  });

  it('retires the estimates once another writer saves a report that replays the conversation', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    const watcher = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    dashboard.save();
    watcher.agg.recordTokenUsage(CONV, {
      timestamp: t0 + 1000,
      model: MODEL,
      inputTokens: 2000,
      outputTokens: 100,
      costUsd: 3,
      usageId: 'msg_1',
    });
    watcher.save();

    const saved = load(dir);
    expect(saved.estimatedCostUsd).toBeCloseTo(3, 9);
    expect(saved.byteEstimates?.costUsd).toBe(0);
  });

  it('keeps the saved estimates across a restart and estimates the calls after it', () => {
    const dir = storageDir();
    const before = startProcess(dir);
    before.agg.recordToolCall(toolCall('cursor', 6000, t0));
    before.save();

    const after = startProcess(dir);
    after.agg.recordToolCall(toolCall('cursor', 3000, t0 + 1000));
    after.save();

    const saved = load(dir);
    expect(saved.estimatedCostUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000) + callUsd(3000), 9);
  });

  it('estimates nothing after a restart once the saved conversation holds a report', () => {
    const dir = storageDir();
    const before = startProcess(dir);
    before.agg.recordToolCall(toolCall('cursor', 6000, t0));
    before.agg.recordTokenUsage(CONV, {
      timestamp: t0 + 1000,
      model: MODEL,
      inputTokens: 2000,
      outputTokens: 100,
      costUsd: 3,
      usageId: 'self-report:1',
      selfReported: true,
    });
    before.save();

    const after = startProcess(dir);
    after.agg.recordToolCall(toolCall('cursor', 6000, t0 + 2000));
    after.save();

    const saved = load(dir);
    expect(saved.toolCallCount).toBe(2);
    expect(saved.estimatedCostUsd).toBeCloseTo(3 + callUsd(6000), 9);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(callUsd(6000), 9);
  });

  it('estimates nothing after a restart once an older build saved exact cost', () => {
    const dir = storageDir();
    const older = new LocalSessionAggregator();
    older.recordToolCall(toolCall('cursor', 0, t0));
    older.recordTokenUsage(CONV, { timestamp: t0 + 1000, model: MODEL, costUsd: 3 });
    const [rollup] = older.toSummaries({
      developer: 'tester',
      outcome: 'in progress',
      repoResolver: new StubRepoResolver(),
      toolSelectionScorer: new ToolSelectionScorer(),
    });
    const { usageLedger: _ledger, ...preLedger } = rollup as unknown as FullSessionSummary;
    new SessionStore({ storagePath: dir })
      .writer('engine')
      .save({ summary: preLedger as FullSessionSummary, retracted: false });

    const after = startProcess(dir);
    after.agg.recordToolCall(toolCall('cursor', 6000, t0 + 2000));
    after.save();

    const saved = load(dir);
    expect(saved.estimatedCostUsd).toBeCloseTo(3, 9);
    expect(saved.byteEstimates).toBeUndefined();
  });

  function saveAsPreLedgerBuild(
    dir: string,
    exact: { costUsd: number; inputTokens: number },
  ): void {
    const older = new LocalSessionAggregator();
    older.recordToolCall(toolCall('cursor', 0, t0));
    const [rollup] = older.toSummaries({
      developer: 'tester',
      outcome: 'in progress',
      repoResolver: new StubRepoResolver(),
      toolSelectionScorer: new ToolSelectionScorer(),
    });
    const { usageLedger: _ledger, ...preLedger } = rollup as unknown as FullSessionSummary;
    const costByDayUsd = { [new Date(t0).toISOString().slice(0, 10)]: exact.costUsd };
    const summary: FullSessionSummary = {
      ...preLedger,
      estimatedCostUsd: exact.costUsd,
      tokensInput: exact.inputTokens,
      tokensOutput: 0,
      costByDayUsd,
      exactTotals: { ...exact, outputTokens: 0, costByDayUsd },
    };
    new SessionStore({ storagePath: dir }).writer('engine').save({ summary, retracted: false });
  }

  it('keeps estimating after an older build saves the conversation with zero exact usage', () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0));
    dashboard.save();
    saveAsPreLedgerBuild(dir, { costUsd: 0, inputTokens: 0 });
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 1000));
    dashboard.save();
    dashboard.agg.recordToolCall(toolCall('cursor', 6000, t0 + 2000));
    dashboard.save();

    const saved = load(dir);
    expect(saved.byteEstimates?.costUsd).toBeCloseTo(3 * callUsd(6000), 9);
    expect(saved.estimatedCostUsd).toBeCloseTo(3 * callUsd(6000), 9);
  });

  it('estimates nothing once an older build saved exact tokens of an unpriced model', () => {
    const dir = storageDir();
    saveAsPreLedgerBuild(dir, { costUsd: 0, inputTokens: 2000 });

    const after = startProcess(dir);
    after.agg.recordToolCall(toolCall('cursor', 6000, t0 + 1000));
    after.save();

    const saved = load(dir);
    expect(saved.byteEstimates).toBeUndefined();
    expect(saved.estimatedCostUsd).toBe(0);
  });

  it('counts an estimate priced at an unpriced model as an unpriced call', () => {
    const dir = storageDir();
    const store = new SessionStore({ storagePath: dir });
    const agg = new LocalSessionAggregator({
      estimator: sessionByteEstimator(store, new CostTracker(), 'claude-foo-9-9'),
    });
    agg.recordToolCall(toolCall('cursor', 6000, t0));
    const [rollup] = agg.toSummaries({
      developer: 'tester',
      outcome: 'in progress',
      repoResolver: new StubRepoResolver(),
      toolSelectionScorer: new ToolSelectionScorer(),
    });
    store.writer('aggregator').save({
      summary: rollup as unknown as FullSessionSummary,
      retracted: false,
    });

    expect(load(dir).unpricedByModel).toEqual({ 'claude-foo-9-9': { calls: 1, tokens: 1500 } });
  });

  it('serves the estimate on the dashboard API', async () => {
    const dir = storageDir();
    const dashboard = startProcess(dir);
    dashboard.agg.recordToolCall(toolCall('cursor', 600_000, Date.now() - 1000));
    dashboard.save();

    const handler = createApiHandler({ sessionStore: new SessionStore({ storagePath: dir }) });
    const get = async (url: string): Promise<unknown> => {
      let body = '';
      const res = {
        writeHead: () => res,
        setHeader: () => undefined,
        end: (chunk?: string | Buffer) => {
          if (chunk) body += chunk.toString();
        },
        headersSent: false,
      } as unknown as ServerResponse;
      await handler({ method: 'GET', url } as IncomingMessage, res);
      return JSON.parse(body);
    };

    const sessions = (await get('/api/sessions')) as FullSessionSummary[];
    const row = sessions.find((s) => s.sessionId === CONV);
    expect(row?.estimatedCostUsd).toBeCloseTo(callUsd(600_000), 9);
    expect(row?.byteEstimates?.costUsd).toBeCloseTo(callUsd(600_000), 9);
    const today = (await get('/api/sessions/today/aggregate')) as { totalCostUsd: number };
    expect(today.totalCostUsd).toBeCloseTo(callUsd(600_000), 9);
  });
});
