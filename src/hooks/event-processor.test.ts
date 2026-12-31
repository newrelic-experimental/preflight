import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { MAX_AGENT_TYPE_LENGTH } from '../lib/agent-id.js';
import { appendToHookBuffer } from '../storage/hook-buffer.js';
import { LocalStore } from '../storage/local-store.js';
import { DEFAULT_MAX_PENDING, HookEventProcessor } from './event-processor.js';
import { mapAssistantUsageEvent } from './copilot-sdk-usage-mapper.js';
import { parseSessionUsageRecord, toSessionUsageLine } from './copilot-session-usage-mapper.js';
import {
  loadSessionStateFixture,
  usageRecordsOf,
} from '../../test/fixtures/copilot-session-state/session-state-fixture.js';
import { LocalSessionAggregator, RepoNameResolver } from '../metrics/local-session-aggregator.js';
import { SessionTracker } from '../metrics/session-tracker.js';
import { SkillActivationTracker } from '../metrics/skill-activation-tracker.js';
import { DEFAULT_IDLE_TIMEOUT_MS } from '../metrics/task-detector.js';
import { ToolSelectionScorer } from '../metrics/tool-selection-scorer.js';
import { AntigravityAdapter } from '../platforms/antigravity-adapter.js';
import { CLAUDE_CODE_ENV_SIGNALS } from '../platforms/claude-code-adapter.js';
import {
  amendRecord,
  type HookEvent,
  type PermissionDeniedHookEvent,
  type PermissionRequestHookEvent,
  type PreHookEvent,
  type PostHookEvent,
  type ToolCallRecord,
  type UserPromptSubmitHookEvent,
} from '../storage/types.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;
let store: LocalStore;
let records: ToolCallRecord[];
let onRecord: jest.Mock<(record: ToolCallRecord) => void>;
const savedEnv: Record<string, string | undefined> = {};
// jest itself runs under Claude Code, so CLAUDECODE is set ambiently in this
// process env — clear it (and its siblings) so the "no platform adapter
// injected" tests exercise a genuine generic-mcp default, not an accidental
// Claude Code match.
const PLATFORM_ENV_KEYS = [
  ...CLAUDE_CODE_ENV_SIGNALS,
  'MCP_CLIENT',
  'NEW_RELIC_AI_PLATFORM',
  'NEW_RELIC_AI_COPILOT_DIR',
];
// CopilotAppAdapter ambient-detects via NEW_RELIC_AI_COPILOT_DIR (defaulting
// to ~/.copilot). A machine that really has the GitHub Copilot desktop app
// or CLI installed has a real ~/.copilot/data.db, so it must be pointed at a
// nonexistent path — not merely deleted — for the "no platform adapter
// injected" tests to reliably fall back to generic-mcp.
const NONEXISTENT_COPILOT_DIR = resolve(tmpdir(), `nr-ep-test-no-copilot-dir-${process.pid}`);

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(tmpdir(), `nr-ep-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  store = new LocalStore(tmpDir);
  store.initialize();
  records = [];
  onRecord = jest.fn((record: ToolCallRecord) => {
    records.push(record);
  });
  for (const key of PLATFORM_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NEW_RELIC_AI_COPILOT_DIR = NONEXISTENT_COPILOT_DIR;
});

afterEach(() => {
  stderrSpy.mockRestore();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makePreEvent(overrides?: Partial<Omit<PreHookEvent, 'mode'>>): PreHookEvent {
  return {
    mode: 'pre',
    tool: 'Read',
    timestamp: 1000,
    inputSize: 42,
    inputHash: 'abc123def456abcd',
    toolUseId: 'toolu_001',
    sessionId: 'sess-001',
    ...overrides,
  };
}

function makePostEvent(overrides?: Partial<Omit<PostHookEvent, 'mode'>>): PostHookEvent {
  return {
    mode: 'post',
    tool: 'Read',
    timestamp: 1050,
    outputSize: 1024,
    success: true,
    toolUseId: 'toolu_001',
    sessionId: 'sess-001',
    ...overrides,
  };
}

function makeFailureEvent(overrides?: Partial<Omit<PostHookEvent, 'mode'>>): PostHookEvent {
  return {
    mode: 'post',
    tool: 'Bash',
    timestamp: 1200,
    success: false,
    error: 'Command exited with non-zero status code 1',
    isInterrupt: false,
    toolUseId: 'toolu_002',
    sessionId: 'sess-001',
    ...overrides,
  };
}

function makePermissionRequestEvent(
  overrides?: Partial<Omit<PermissionRequestHookEvent, 'mode'>>,
): PermissionRequestHookEvent {
  return {
    mode: 'permission_request',
    tool: 'Read',
    timestamp: 1001,
    toolUseId: 'toolu_001',
    sessionId: 'sess-001',
    ...overrides,
  };
}

function makePermissionDeniedEvent(
  overrides?: Partial<Omit<PermissionDeniedHookEvent, 'mode'>>,
): PermissionDeniedHookEvent {
  return {
    mode: 'permission_denied',
    tool: 'Read',
    timestamp: 1002,
    toolUseId: 'toolu_001',
    sessionId: 'sess-001',
    deniedReason: 'Blocked by permission rules',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('HookEventProcessor', () => {
  describe('processEvents() — paired pre + post', () => {
    it('produces a ToolCallRecord with correct durationMs', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
      });

      processor.processEvents([
        makePreEvent({ timestamp: 1000 }),
        makePostEvent({ timestamp: 1050 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolName).toBe('Read');
      expect(record.toolUseId).toBe('toolu_001');
      expect(record.durationMs).toBe(50);
      expect(record.success).toBe(true);
      expect(record.sessionId).toBe('sess-001');
      expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(record.timestamp).toBe(1000);
      expect(record.permissionWaitMs).toBeNull();
    });

    it('prefers the native duration_ms over the pre/post wall-clock delta, and reports the gap as permissionWaitMs', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Wall-clock delta is 500ms (a permission prompt sat in the middle),
      // but the tool itself only ran for 40ms per Claude Code's own report.
      processor.processEvents([
        makePreEvent({ timestamp: 1000 }),
        makePostEvent({ timestamp: 1500, nativeDurationMs: 40 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.durationMs).toBe(40);
      expect(record.permissionWaitMs).toBe(460);
    });

    it('falls back to the wall-clock delta when nativeDurationMs is absent', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ timestamp: 1000 }),
        makePostEvent({ timestamp: 1500 }),
      ]);

      const record = records[0]!;
      expect(record.durationMs).toBe(500);
      expect(record.permissionWaitMs).toBeNull();
    });

    it('clamps permissionWaitMs to 0 when the native duration exceeds the wall-clock delta', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Pathological clock skew: native duration reported larger than the
      // wall-clock gap this collector observed between the two hooks.
      processor.processEvents([
        makePreEvent({ timestamp: 1000 }),
        makePostEvent({ timestamp: 1050, nativeDurationMs: 90 }),
      ]);

      const record = records[0]!;
      expect(record.durationMs).toBe(90);
      expect(record.permissionWaitMs).toBe(0);
    });

    it('includes inputSizeBytes, outputSizeBytes, and inputHash', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ inputSize: 100, inputHash: 'hash1234hash1234' }),
        makePostEvent({ outputSize: 2048 }),
      ]);

      const record = records[0]!;
      expect(record.inputSizeBytes).toBe(100);
      expect(record.outputSizeBytes).toBe(2048);
      expect(record.inputHash).toBe('hash1234hash1234');
    });

    it('includes transcriptPath when the pre event carries one', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ transcriptPath: '/tmp/fake-transcript.jsonl' }),
        makePostEvent(),
      ]);

      const record = records[0]!;
      expect(record.transcriptPath).toBe('/tmp/fake-transcript.jsonl');
    });

    it('includes agentId/agentType from the pre event', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ agentId: 'agent-abc123', agentType: 'general-purpose' }),
        makePostEvent(),
      ]);

      const record = records[0]!;
      expect(record.agentId).toBe('agent-abc123');
      expect(record.agentType).toBe('general-purpose');
    });

    it('falls back to the post event agentId/agentType when the pre event has none', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent(),
        makePostEvent({ agentId: 'agent-def456', agentType: 'Explore' }),
      ]);

      const record = records[0]!;
      expect(record.agentId).toBe('agent-def456');
      expect(record.agentType).toBe('Explore');
    });

    it('drops a malformed or oversized agentId and falls back to the post event', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ agentId: 'x'.repeat(500) }),
        makePostEvent({ agentId: 'agent-def456' }),
      ]);
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_2', agentId: 'agent\nforged' }),
        makePostEvent({ toolUseId: 'toolu_2' }),
      ]);

      expect(records[0]!.agentId).toBe('agent-def456');
      expect(records[1]!.agentId).toBeUndefined();
    });

    it('falls back to the post event transcriptPath/permissionMode when the pre event has none', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent(),
        makePostEvent({ transcriptPath: '/tmp/post-transcript.jsonl', permissionMode: 'plan' }),
      ]);

      const record = records[0]!;
      expect(record.transcriptPath).toBe('/tmp/post-transcript.jsonl');
      expect(record.permissionMode).toBe('plan');
    });

    it('prefers the pre event transcriptPath/permissionMode over a conflicting post value', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ transcriptPath: '/tmp/pre.jsonl', permissionMode: 'default' }),
        makePostEvent({ transcriptPath: '/tmp/post.jsonl', permissionMode: 'plan' }),
      ]);

      const record = records[0]!;
      expect(record.transcriptPath).toBe('/tmp/pre.jsonl');
      expect(record.permissionMode).toBe('default');
    });

    it('falls back to the post event cwd when the pre event has none', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([makePreEvent(), makePostEvent({ cwd: '/projects/post-only' })]);

      const record = records[0]!;
      expect(record.cwd).toBe('/projects/post-only');
    });

    it('prefers the pre event agentId/agentType over a conflicting post event value', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ agentId: 'agent-abc123', agentType: 'general-purpose' }),
        makePostEvent({ agentId: 'agent-def456', agentType: 'Explore' }),
      ]);

      const record = records[0]!;
      expect(record.agentId).toBe('agent-abc123');
      expect(record.agentType).toBe('general-purpose');
    });

    it('drops an envelope agentType that is oversized, has a control character or is not a string', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      const invalidTypes: unknown[] = [
        'x'.repeat(MAX_AGENT_TYPE_LENGTH + 1),
        'Explore\nInjected',
        42,
      ];

      processor.processEvents(
        invalidTypes.flatMap((agentType, i) => [
          makePreEvent({
            toolUseId: `toolu_bad_${i}`,
            agentId: 'agent-abc123',
            agentType: agentType as string,
          }),
          makePostEvent({ toolUseId: `toolu_bad_${i}` }),
        ]),
      );

      expect(records).toHaveLength(invalidTypes.length);
      for (const record of records) {
        expect(record.agentId).toBe('agent-abc123');
        expect(record).not.toHaveProperty('agentType');
      }
    });

    it('falls back to a valid post event agentType when the pre event value is invalid', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ agentType: 'Explore\u0007' }),
        makePostEvent({ agentType: 'Explore' }),
      ]);

      expect(records[0]!.agentType).toBe('Explore');
    });

    it('omits agentId/agentType for a parent-session tool call', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([makePreEvent(), makePostEvent()]);

      const record = records[0]!;
      expect(record.agentId).toBeUndefined();
      expect(record.agentType).toBeUndefined();
    });
  });

  describe('processEvents() — interleaved ordering', () => {
    it('correctly pairs Read-with-Read and Grep-with-Grep by toolUseId', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Read', toolUseId: 'toolu_read', timestamp: 1000 }),
        makePreEvent({ tool: 'Grep', toolUseId: 'toolu_grep', timestamp: 1010 }),
        makePostEvent({ tool: 'Grep', toolUseId: 'toolu_grep', timestamp: 1020 }),
        makePostEvent({ tool: 'Read', toolUseId: 'toolu_read', timestamp: 1100 }),
      ]);

      expect(records).toHaveLength(2);

      // Grep completes first (its post came first)
      const grepRecord = records.find((r) => r.toolName === 'Grep')!;
      expect(grepRecord.toolUseId).toBe('toolu_grep');
      expect(grepRecord.durationMs).toBe(10);

      // Read completes second
      const readRecord = records.find((r) => r.toolName === 'Read')!;
      expect(readRecord.toolUseId).toBe('toolu_read');
      expect(readRecord.durationMs).toBe(100);
    });
  });

  describe('processEvents() — PostToolUseFailure', () => {
    it('pairs pre + failure into record with success=false and error', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_002', timestamp: 1000 }),
        makeFailureEvent({ timestamp: 1200 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolName).toBe('Bash');
      expect(record.success).toBe(false);
      expect(record.error).toBe('Command exited with non-zero status code 1');
      expect(record.durationMs).toBe(200);
    });
  });

  describe('two completions for one call', () => {
    const failedPost = makePostEvent({
      tool: 'Bash',
      toolUseId: 'toolu_002',
      timestamp: 1150,
      success: false,
      outputSize: 64,
    });
    const succeededPost = { ...failedPost, success: true };
    const failure = makeFailureEvent({ timestamp: 1200 });
    const pre = makePreEvent({ tool: 'Bash', toolUseId: 'toolu_002', timestamp: 1000 });

    let amends: ToolCallRecord[];
    function finalRecords(events: HookEvent[]): ToolCallRecord[] {
      amends = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onRecordAmend: (record) => amends.push(record),
      });
      processor.processEvents(events);
      return records.map((r) =>
        amends.filter((a) => a.id === r.id).reduce((prev, a) => amendRecord(prev, a), r),
      );
    }

    it.each([
      ['a failed post, then a failure event', [pre, failedPost, failure]],
      ['a failure event, then a failed post', [pre, failure, failedPost]],
      ['a succeeded post, then a failure event', [pre, succeededPost, failure]],
      ['a failure event, then a succeeded post', [pre, failure, succeededPost]],
      ['a failed post, then a failure event, with no pre', [failedPost, failure]],
    ])('records %s once, failed, with the error text', (_label, events) => {
      expect(finalRecords(events)).toMatchObject([
        {
          toolUseId: 'toolu_002',
          success: false,
          error: 'Command exited with non-zero status code 1',
          outputSizeBytes: 64,
          durationMs: events[0] === pre ? (events[1] as PostHookEvent).timestamp - 1000 : null,
        },
      ]);
    });

    it("takes the later report's tool output where the first had none", () => {
      const withExitCode = { ...failedPost, toolOutput: { exitCode: 1 } };
      expect(finalRecords([pre, failure, withExitCode])).toMatchObject([{ exitCode: 1 }]);
    });

    it("keeps the first report's value where both reports carry one", () => {
      const larger = { ...failedPost, outputSize: 128 };
      expect(finalRecords([pre, failedPost, larger, failure])).toMatchObject([
        { outputSizeBytes: 64 },
      ]);
    });

    it('amends once when the same report repeats', () => {
      finalRecords([pre, failedPost, failure, failure]);
      expect(amends).toHaveLength(1);
    });

    it.each([
      ['a post', succeededPost],
      ['a failure event', failure],
    ])('records a pre and %s as one record, unamended', (_label, completion) => {
      const onRecordAmend = jest.fn();
      const processor = new HookEventProcessor({ store, onRecord, onRecordAmend });
      processor.processEvents([pre, completion]);

      expect(records).toMatchObject([{ success: completion.success }]);
      expect(onRecordAmend).not.toHaveBeenCalled();
    });

    it.each([
      ['with', [makePreEvent({ sessionId: 'sess-b' }), makePostEvent({ sessionId: 'sess-b' })]],
      ['without', [makePostEvent({ sessionId: 'sess-b' })]],
    ])('records a call %s a pre in another session that reuses the id', (_label, other) => {
      const call = [makePreEvent({ sessionId: 'sess-a' }), makePostEvent({ sessionId: 'sess-a' })];
      finalRecords([...call, ...other]);

      expect(records.map((r) => r.sessionId)).toEqual(['sess-a', 'sess-b']);
      expect(amends).toEqual([]);
    });

    it('records a new call when a pre reuses the id of a completed one', () => {
      finalRecords([pre, failedPost, pre, failure]);

      expect(records).toMatchObject([{ success: false }, { success: false, error: failure.error }]);
      expect(amends).toEqual([]);
    });

    it('keeps at most maxPendingEvents completed calls to amend', () => {
      const amends: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        maxPendingEvents: 1,
        onRecordAmend: (record) => amends.push(record),
      });
      processor.processEvents([failedPost, makePostEvent({ toolUseId: 'toolu_other' }), failure]);

      expect(records).toHaveLength(3);
      expect(amends).toEqual([]);
    });
  });

  describe('session stats for two completions of one call', () => {
    class NoRepoResolver extends RepoNameResolver {
      override resolve(): null {
        return null;
      }
    }

    const sessionId = 'a143754c-f742-40b7-bf1a-7dc01ad1932f';
    const pre = makePreEvent({ tool: 'Bash', toolUseId: 'toolu_002', sessionId });
    const succeeded = makePostEvent({ tool: 'Bash', toolUseId: 'toolu_002', sessionId });
    const failure = makeFailureEvent({ sessionId, isInterrupt: true });
    const failedOnce = {
      toolCallCount: 1,
      toolErrorCount: 1,
      toolErrorsByType: { interrupted: 1 },
      toolSuccessRate: 0,
      toolSuccessRateByTool: { Bash: 0 },
      toolDurationMsByTool: { Bash: { count: 1 } },
      toolCallTimeline: [{ success: false }],
    };
    const counted: ToolCallRecord = {
      id: 'rec-002',
      sessionId,
      toolName: 'Bash',
      toolUseId: 'toolu_002',
      timestamp: 1000,
      durationMs: 50,
      success: true,
    };

    function summaryOf(aggregator: LocalSessionAggregator) {
      return aggregator.toSummaries({
        developer: 'tester',
        outcome: 'in progress',
        repoResolver: new NoRepoResolver(),
        toolSelectionScorer: new ToolSelectionScorer(),
      })[0];
    }

    function statsAfter(events: HookEvent[]) {
      const tracker = new SessionTracker(sessionId, DEFAULT_MAX_PENDING);
      const aggregator = new LocalSessionAggregator();
      const processor = new HookEventProcessor({
        store,
        onRecord: (record) => {
          tracker.recordToolCall(record);
          aggregator.recordToolCall(record);
        },
        onRecordAmend: (record) => {
          tracker.amendToolCall(record);
          aggregator.amendToolCall(record);
        },
      });
      processor.processEvents(events);
      return { metrics: tracker.getMetrics(), summary: summaryOf(aggregator) };
    }

    it.each([
      ['a succeeded post, then a failure event', [pre, succeeded, failure]],
      ['a failure event, then a succeeded post', [pre, failure, succeeded]],
      ['a succeeded post, then the same failure event twice', [pre, succeeded, failure, failure]],
    ])('counts %s as one failed call', (_label, events) => {
      const { metrics, summary } = statsAfter(events);

      expect(metrics).toMatchObject(failedOnce);
      expect(summary).toMatchObject({
        toolCallCount: 1,
        toolSuccessRate: 0,
        timeline: [{ toolUseId: 'toolu_002', success: false, errorType: 'interrupted' }],
      });
    });

    it('fails a counted success that a failure amends, once', () => {
      const tracker = new SessionTracker(sessionId, 10);
      const call = { ...counted, exitCode: 0 };
      tracker.recordToolCall(call);
      const failed = { ...call, success: false, errorType: 'interrupted', error: 'exit 1' };
      tracker.amendToolCall(failed);
      tracker.amendToolCall(failed);

      expect(tracker.getMetrics()).toMatchObject({
        ...failedOnce,
        bashExitCodes: { '0': 1 },
        toolDurationMsByTool: { Bash: { count: 1, sum: 50 } },
      });
    });

    it('fails a timed-out call that a late post completed and a failure then amends', () => {
      const tracker = new SessionTracker(sessionId, 10);
      tracker.recordToolCall({
        ...counted,
        durationMs: null,
        success: false,
        errorType: 'timeout',
      });
      tracker.amendToolCall(counted);
      tracker.amendToolCall({ ...counted, success: false, errorType: 'interrupted' });

      expect(tracker.getMetrics()).toMatchObject(failedOnce);
    });

    it('fails a call a seed also counted when a failure amends it', () => {
      const tracker = new SessionTracker(sessionId, 10);
      const timedOut = { ...counted, id: 'rec-003', toolUseId: 'toolu_003' };
      tracker.seedFromPersisted({
        sessionId,
        toolCallCount: 2,
        bashCommandCount: 2,
        toolNameByUseId: new Map([
          ['toolu_002', 'Bash'],
          ['toolu_003', 'Bash'],
        ]),
      });
      tracker.recordToolCall(counted);
      tracker.recordToolCall({
        ...timedOut,
        durationMs: null,
        success: false,
        errorType: 'timeout',
      });
      tracker.amendToolCall({ ...counted, success: false });
      tracker.amendToolCall(timedOut);
      tracker.amendToolCall({ ...timedOut, success: false });

      expect(tracker.getOwnCallCounts()).toMatchObject({ toolCallCount: 2, toolSuccessRate: 0 });
    });

    it("ignores a failure for a guessed session's call once the guess is corrected", () => {
      const tracker = new SessionTracker(sessionId, 10);
      tracker.recordToolCall(counted);
      tracker.adoptSessionId('b254865d-0853-41c8-ac2b-8ed12be2a040', [], true);
      tracker.amendToolCall({ ...counted, success: false });

      expect(tracker.getMetrics()).toMatchObject({ toolCallCount: 0, toolErrorCount: 0 });
    });

    it('saves a counted success that a failure amends as one failed call, once', () => {
      const aggregator = new LocalSessionAggregator();
      aggregator.recordToolCall(counted);
      const failed = { ...counted, success: false, errorType: 'interrupted', error: 'exit 1' };
      aggregator.amendToolCall(failed);
      aggregator.amendToolCall(failed);

      expect(summaryOf(aggregator)).toMatchObject({
        toolCallCount: 1,
        toolSuccessRate: 0,
        timeline: [{ success: false, errorType: 'interrupted' }],
      });
    });
  });

  describe('processEvents() — orphaned post (no matching pre)', () => {
    it('creates a record with durationMs: null that keeps the post event cwd', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePostEvent({
          toolUseId: 'toolu_orphan',
          timestamp: 2000,
          outputSize: 512,
          cwd: '/projects/test',
        }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolUseId).toBe('toolu_orphan');
      expect(record.timestamp).toBe(2000);
      expect(record.durationMs).toBeNull();
      expect(record.success).toBe(true);
      expect(record.outputSizeBytes).toBe(512);
      expect(record.cwd).toBe('/projects/test');
    });

    it('still reports agentId/agentType from the post event with no matching pre-event', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePostEvent({
          toolUseId: 'toolu_orphan_agent',
          timestamp: 2000,
          agentId: 'agent-ghi789',
          agentType: 'general-purpose',
        }),
      ]);

      const record = records[0]!;
      expect(record.agentId).toBe('agent-ghi789');
      expect(record.agentType).toBe('general-purpose');
    });

    it('reports durationMs from nativeDurationMs and starts the call that long before the post', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePostEvent({
          toolUseId: 'toolu_orphan_native',
          timestamp: 2000,
          nativeDurationMs: 75,
        }),
      ]);

      const record = records[0]!;
      expect(record.durationMs).toBe(75);
      expect(record.timestamp).toBe(1925);
    });
  });

  describe('processEvents() — Antigravity pairing', () => {
    // The collector falls back to tool "unknown" for a PostToolUse payload
    // without `toolCall`; pairing by the stepIdx toolUseId still recovers it.
    it('pairs by the stepIdx toolUseId and takes toolName from the pre-event', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        platformAdapter: new AntigravityAdapter(),
      });

      processor.processEvents([
        makePreEvent({ tool: 'run_command', toolUseId: '19', timestamp: 1000 }),
        makePostEvent({ tool: 'unknown', toolUseId: '19', timestamp: 1200 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolName).toBe('Bash');
      expect(record.toolUseId).toBe('19');
      expect(record.durationMs).toBe(200);
      expect(record.success).toBe(true);
    });

    it('pairs a pre/post without stepIdx by tool name when neither carries a toolUseId', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        platformAdapter: new AntigravityAdapter(),
      });

      processor.processEvents([
        makePreEvent({ tool: 'run_command', toolUseId: undefined, timestamp: 1000 }),
        makePostEvent({ tool: 'run_command', toolUseId: undefined, timestamp: 1200 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Bash');
      expect(records[0]!.durationMs).toBe(200);
      expect(processor.pendingCount).toBe(0);
    });
  });

  describe('orphan timeout sweep', () => {
    it('emits timeout record for pre events older than orphanTimeoutMs', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        orphanTimeoutMs: 5000,
      });

      // Insert a pre event with timestamp far in the past
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_old', timestamp: Date.now() - 10_000 }),
      ]);

      expect(records).toHaveLength(0);
      expect(processor.pendingCount).toBe(1);

      // Write a dummy event to buffer so the poll cycle runs processEvents + sweepOrphans
      store.appendToBuffer(makePreEvent({ toolUseId: 'toolu_new', timestamp: Date.now() }));

      // Manually trigger what poll() does: drain + process + sweep
      const drained = store.drainBuffer();
      processor.processEvents(drained);
      // Access sweepOrphans via a second processEvents + stop cycle
      // Simpler: just call stop() which flushes pending
      processor.stop();

      // The old pre should be flushed as timeout
      const timeoutRecord = records.find((r) => r.toolUseId === 'toolu_old');
      expect(timeoutRecord).toBeDefined();
      expect(timeoutRecord!.success).toBe(false);
      expect(timeoutRecord!.errorType).toBe('timeout');
      expect(timeoutRecord!.durationMs).toBeNull();
    });
  });

  describe('orphan sweep — hook-blocked classification', () => {
    // Real shape captured from a live Claude Code transcript: a PreToolUse
    // hook exiting 2 produces a synthetic tool_result on the original
    // tool_use_id, is_error true, content prefixed "PreToolUse:<Tool> hook
    // error:" — Claude Code fires no dedicated hook event for this case, so
    // the transcript is the only place the block is visible.
    function writeHookBlockTranscript(path: string, toolUseId: string): void {
      writeFileSync(
        path,
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: toolUseId,
                is_error: true,
                content:
                  "PreToolUse:Bash hook error: [echo 'DENIED: test guard blocked this command' >&2; exit 2]: DENIED: test guard blocked this command\n",
              },
            ],
          },
        }) + '\n',
      );
    }

    it('classifies an orphan as "hook_blocked" when the transcript shows a PreToolUse hook-error tool_result', () => {
      const transcriptPath = resolve(tmpDir, 'transcript-blocked.jsonl');
      writeHookBlockTranscript(transcriptPath, 'toolu_blocked');

      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_blocked', tool: 'Bash', timestamp: 1000, transcriptPath }),
      ]);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('hook_blocked');
      expect(records[0]!.success).toBe(false);
      expect(records[0]!.durationMs).toBeNull();
    });

    it('still classifies as "timeout" when the transcript has no entry for this toolUseId', () => {
      const transcriptPath = resolve(tmpDir, 'transcript-unrelated.jsonl');
      writeHookBlockTranscript(transcriptPath, 'toolu_someone_else');

      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([
        makePreEvent({
          toolUseId: 'toolu_real_orphan',
          tool: 'Bash',
          timestamp: 1000,
          transcriptPath,
        }),
      ]);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('timeout');
    });

    it('still classifies as "timeout" when the matching tool_result is not a hook-block error', () => {
      const transcriptPath = resolve(tmpDir, 'transcript-other-error.jsonl');
      writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_genuine_error',
                is_error: true,
                content: 'ENOENT: no such file or directory',
              },
            ],
          },
        }) + '\n',
      );

      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([
        makePreEvent({
          toolUseId: 'toolu_genuine_error',
          tool: 'Bash',
          timestamp: 1000,
          transcriptPath,
        }),
      ]);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('timeout');
    });

    it('still classifies as "timeout" when transcriptPath is absent', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_no_transcript', tool: 'Bash', timestamp: 1000 }),
      ]);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('timeout');
    });
  });

  describe('rapid sequence', () => {
    it('correctly pairs 50 tool calls', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      const events: HookEvent[] = [];
      for (let i = 0; i < 50; i++) {
        events.push(
          makePreEvent({
            tool: `tool-${i}`,
            toolUseId: `toolu_${i}`,
            timestamp: 1000 + i * 10,
          }),
        );
      }
      for (let i = 0; i < 50; i++) {
        events.push(
          makePostEvent({
            tool: `tool-${i}`,
            toolUseId: `toolu_${i}`,
            timestamp: 1000 + i * 10 + 5,
            outputSize: i * 100,
          }),
        );
      }

      processor.processEvents(events);

      expect(records).toHaveLength(50);
      for (let i = 0; i < 50; i++) {
        const record = records.find((r) => r.toolUseId === `toolu_${i}`)!;
        expect(record).toBeDefined();
        expect(record.toolName).toBe(`tool-${i}`);
        expect(record.durationMs).toBe(5);
        expect(record.success).toBe(true);
      }
    });
  });

  describe('empty buffer', () => {
    it('emits no records from empty event list', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([]);

      expect(records).toHaveLength(0);
    });
  });

  describe('start() / stop() lifecycle', () => {
    it('start() begins polling and stop() halts', () => {
      jest.useFakeTimers();

      try {
        // Write events to the buffer before starting
        store.appendToBuffer(makePreEvent({ timestamp: Date.now() }));
        store.appendToBuffer(makePostEvent({ timestamp: Date.now() + 50 }));

        const processor = new HookEventProcessor({
          store,
          onRecord,
          pollIntervalMs: 50,
        });

        processor.start();

        // Advance past poll interval
        jest.advanceTimersByTime(100);

        processor.stop();

        // Should have drained the buffer and produced a record
        expect(records.length).toBeGreaterThanOrEqual(1);
        expect(records[0]!.toolName).toBe('Read');
      } finally {
        jest.useRealTimers();
      }
    });

    it('stop() is idempotent', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      processor.start();
      processor.stop();
      processor.stop(); // second call is a no-op
      expect(records).toHaveLength(0);
    });

    it('start() guards against double-start', () => {
      jest.useFakeTimers();
      try {
        const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 50 });
        processor.start();
        processor.start(); // should warn but not crash
        processor.stop();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('stop() flushes pending pre events as timeouts', () => {
    it('emits timeout records for all pending pre events, keeping every pre event attribution field', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      const attribution = {
        cwd: '/projects/a',
        transcriptPath: '/tmp/a.jsonl',
        permissionMode: 'default',
        agentId: 'agent-timeout',
        agentType: 'Explore',
        platform: 'claude-code',
      };

      // Add pre events without any corresponding post
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_a', tool: 'Read', timestamp: 1000, ...attribution }),
        makePreEvent({ toolUseId: 'toolu_b', tool: 'Write', timestamp: 1010, ...attribution }),
      ]);

      expect(records).toHaveLength(0);
      expect(processor.pendingCount).toBe(2);

      processor.stop();

      expect(records).toHaveLength(2);
      for (const record of records) {
        expect(record.success).toBe(false);
        expect(record.errorType).toBe('timeout');
        expect(record.durationMs).toBeNull();
        expect(record).toMatchObject(attribution);
      }

      const tools = records.map((r) => r.toolName).sort();
      expect(tools).toEqual(['Read', 'Write']);
    });
  });

  describe('permission lifecycle — denied', () => {
    it('completes a pending pre as errorType "denied" on PermissionDenied (auto mode, no request)', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_d1', timestamp: 1000 }),
        makePermissionDeniedEvent({ toolUseId: 'toolu_d1', timestamp: 1005 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolName).toBe('Bash');
      expect(record.toolUseId).toBe('toolu_d1');
      expect(record.success).toBe(false);
      expect(record.errorType).toBe('denied');
      expect(record.error).toBe('Blocked by permission rules');
      expect(record.durationMs).toBeNull();
      expect(processor.pendingCount).toBe(0);
    });

    it('completes a permission-requested pre as "denied" (request → denied)', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_d2', timestamp: 1000 }),
        makePermissionRequestEvent({ toolUseId: 'toolu_d2', timestamp: 1001 }),
        makePermissionDeniedEvent({ toolUseId: 'toolu_d2', timestamp: 1010 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('denied');
      expect(processor.pendingCount).toBe(0);
    });

    it('drops a PermissionDenied without a pending pre — no synthesized record', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([makePermissionDeniedEvent({ toolUseId: 'toolu_unmatched' })]);

      expect(records).toHaveLength(0);
      expect(processor.pendingCount).toBe(0);
    });

    it('carries every pre-event attribution field onto the denied record', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      const attribution = {
        cwd: '/projects/test',
        transcriptPath: '/tmp/fake-transcript.jsonl',
        permissionMode: 'default',
        platform: 'claude-code',
        agentId: 'agent-denied',
        agentType: 'general-purpose',
      };

      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_d3', timestamp: 1000, ...attribution }),
        makePermissionDeniedEvent({ toolUseId: 'toolu_d3', timestamp: 1005 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!).toMatchObject(attribution);
    });
  });

  describe('permission lifecycle — rejection inferred from sweep', () => {
    it('drops a PermissionRequest without a pending pre', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([makePermissionRequestEvent({ toolUseId: 'toolu_unmatched' })]);

      expect(records).toHaveLength(0);
      expect(processor.pendingCount).toBe(0);
    });

    it('sweeps a bare orphan as "timeout" at the 60s TTL, unchanged', () => {
      jest.useFakeTimers();
      try {
        const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
        processor.start();
        processor.processEvents([makePreEvent({ toolUseId: 'toolu_bare', timestamp: Date.now() })]);

        jest.advanceTimersByTime(59_000);
        expect(records).toHaveLength(0);

        jest.advanceTimersByTime(2_000);
        expect(records).toHaveLength(1);
        expect(records[0]!.errorType).toBe('timeout');
        expect(records[0]!.success).toBe(false);
        processor.stop();
      } finally {
        jest.useRealTimers();
      }
    });

    it('sweeps a permission-requested orphan as "rejected" only after the 5-minute TTL', () => {
      jest.useFakeTimers();
      try {
        const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
        processor.start();
        processor.processEvents([
          makePreEvent({ tool: 'Edit', toolUseId: 'toolu_rej', timestamp: Date.now() }),
          makePermissionRequestEvent({ toolUseId: 'toolu_rej', timestamp: Date.now() }),
        ]);

        // Outlives the plain 60s orphan TTL — the prompt is still open.
        jest.advanceTimersByTime(61_000);
        expect(records).toHaveLength(0);

        jest.advanceTimersByTime(240_000);
        expect(records).toHaveLength(1);
        const record = records[0]!;
        expect(record.errorType).toBe('rejected');
        expect(record.success).toBe(false);
        expect(record.durationMs).toBeNull();
        expect(record.toolName).toBe('Edit');
        processor.stop();
      } finally {
        jest.useRealTimers();
      }
    });

    it('amends the rejected record with an approval later than the TTL', () => {
      jest.useFakeTimers();
      try {
        const onRecordAmend = jest.fn();
        const processor = new HookEventProcessor({
          store,
          onRecord,
          onRecordAmend,
          pollIntervalMs: 1000,
        });
        processor.start();
        processor.processEvents([
          makePreEvent({ toolUseId: 'toolu_late', timestamp: Date.now() }),
          makePermissionRequestEvent({ toolUseId: 'toolu_late', timestamp: Date.now() }),
        ]);

        jest.advanceTimersByTime(301_000);
        expect(records).toHaveLength(1);
        expect(records[0]!.errorType).toBe('rejected');

        processor.processEvents([
          makePostEvent({ toolUseId: 'toolu_late', timestamp: Date.now() }),
        ]);

        expect(records).toHaveLength(1);
        expect(onRecordAmend).toHaveBeenCalledWith(
          expect.objectContaining({ id: records[0]!.id, success: true }),
        );
        processor.stop();
      } finally {
        jest.useRealTimers();
      }
    });

    it('stop() flushes a permission-requested entry as "rejected", not "timeout"', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_flush', timestamp: 1000 }),
        makePermissionRequestEvent({ toolUseId: 'toolu_flush', timestamp: 1001 }),
      ]);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('rejected');
    });

    it('pairs normally when the user approves within the TTL — the common case', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_approved', timestamp: 1000 }),
        makePermissionRequestEvent({ toolUseId: 'toolu_approved', timestamp: 1001 }),
        makePostEvent({ toolUseId: 'toolu_approved', timestamp: 1500 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolName).toBe('Bash');
      expect(record.success).toBe(true);
      expect(record.errorType).toBeUndefined();
      expect(record.durationMs).toBe(500);
      expect(processor.pendingCount).toBe(0);
    });
  });

  describe('permission lifecycle — a request with no toolUseId', () => {
    const edit = (toolUseId: string, sessionId = 'sess-001'): PreHookEvent =>
      makePreEvent({ tool: 'Edit', toolUseId, sessionId, inputHash: 'hash-a', timestamp: 1000 });
    const request = (overrides?: Partial<Omit<PermissionRequestHookEvent, 'mode'>>) =>
      makePermissionRequestEvent({
        tool: 'Edit',
        toolUseId: undefined,
        inputHash: 'hash-a',
        timestamp: 1001,
        ...overrides,
      });
    /** `toolUseId:errorType` of each record once `stop()` flushes the calls left open. */
    const flushed = (events: HookEvent[]): string[] => {
      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents(events);
      processor.stop();
      return records.map((r) => `${r.toolUseId}:${r.errorType}`).sort();
    };

    it('marks the open pre with the same session, tool and input hash', () => {
      expect(flushed([edit('toolu_a'), request()])).toEqual(['toolu_a:rejected']);
    });

    it('marks no pre when two open pres match, since it cannot tell which was asked', () => {
      expect(flushed([edit('toolu_a'), edit('toolu_b'), request()])).toEqual([
        'toolu_a:timeout',
        'toolu_b:timeout',
      ]);
    });

    it('marks the second of two identical calls once the first is already marked', () => {
      expect(flushed([edit('toolu_a'), request(), edit('toolu_b'), request()])).toEqual([
        'toolu_a:rejected',
        'toolu_b:rejected',
      ]);
    });

    it('ignores a pre in another session, or with another input hash or tool', () => {
      expect(
        flushed([
          edit('toolu_a', 'sess-002'),
          makePreEvent({ tool: 'Edit', toolUseId: 'toolu_b', inputHash: 'hash-b' }),
          makePreEvent({ tool: 'Write', toolUseId: 'toolu_c', inputHash: 'hash-a' }),
          request(),
        ]),
      ).toEqual(['toolu_a:timeout', 'toolu_b:timeout', 'toolu_c:timeout']);
    });

    it('compares the request by the name the platform maps its tool to', () => {
      // Devin sends its shell tool as `exec`, which the pre is recorded under as Bash.
      const exec = { tool: 'exec', inputHash: 'hash-a', platform: 'devin' };
      expect(
        flushed([
          makePreEvent({ ...exec, toolUseId: 'toolu_a', timestamp: 1000 }),
          request({ tool: 'exec' }),
        ]),
      ).toEqual(['toolu_a:rejected']);
    });

    it('marks nothing when the request carries no input hash either', () => {
      expect(flushed([edit('toolu_a'), request({ inputHash: undefined })])).toEqual([
        'toolu_a:timeout',
      ]);
    });
  });

  describe('PostToolUseFailure with is_interrupt', () => {
    it('classifies a paired interrupt failure as errorType "interrupted"', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_int', timestamp: 1000 }),
        makeFailureEvent({ toolUseId: 'toolu_int', timestamp: 1500, isInterrupt: true }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.errorType).toBe('interrupted');
      expect(record.success).toBe(false);
      expect(record.error).toBe('Command exited with non-zero status code 1');
      expect(record.durationMs).toBe(500);
    });

    it('leaves errorType unset for a non-interrupt failure', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_fail', timestamp: 1000 }),
        makeFailureEvent({ toolUseId: 'toolu_fail', timestamp: 1500, isInterrupt: false }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBeUndefined();
      expect(records[0]!.success).toBe(false);
    });

    it('classifies an orphaned interrupt failure as "interrupted" too', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makeFailureEvent({ toolUseId: 'toolu_orphan_int', timestamp: 1500, isInterrupt: true }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('interrupted');
      expect(records[0]!.durationMs).toBeNull();
    });
  });

  describe('missing toolUseId fallback', () => {
    it('pairs pre and post events without toolUseId via FIFO tool-name search', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Events without toolUseId — fallback pairing via oldest-pending-by-tool FIFO
      processor.processEvents([
        { mode: 'pre', tool: 'Read', timestamp: 5000, inputSize: 10 } as HookEvent,
        {
          mode: 'post',
          tool: 'Read',
          timestamp: 5100,
          outputSize: 100,
          success: true,
        } as HookEvent,
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Read');
      expect(records[0]!.durationMs).toBe(100);
    });

    it('does not drop parallel same-tool pre-events that share a timestamp', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Two Read pre-events at the same millisecond — previously the second
      // overwrote the first in this.pending (collision on the fallback key).
      processor.processEvents([
        { mode: 'pre', tool: 'Read', timestamp: 5000, inputSize: 10 } as HookEvent,
        { mode: 'pre', tool: 'Read', timestamp: 5000, inputSize: 20 } as HookEvent,
        {
          mode: 'post',
          tool: 'Read',
          timestamp: 5100,
          outputSize: 100,
          success: true,
        } as HookEvent,
        {
          mode: 'post',
          tool: 'Read',
          timestamp: 5200,
          outputSize: 200,
          success: true,
        } as HookEvent,
      ]);

      // Both pre-events survive; each pairs with one post-event
      expect(records).toHaveLength(2);
      expect(records.every((r) => r.toolName === 'Read')).toBe(true);
    });

    it('pairs a post with a pre of its own session, or of any session when it has none', () => {
      const processor = new HookEventProcessor({ store, onRecord, drainAllSessions: true });

      processor.processEvents([
        { mode: 'pre', tool: 'Read', timestamp: 5000, sessionId: 'sess-a' } as HookEvent,
        { mode: 'pre', tool: 'Read', timestamp: 5010, sessionId: 'sess-b' } as HookEvent,
        { mode: 'post', tool: 'Read', timestamp: 5100, sessionId: 'sess-b' } as HookEvent,
        { mode: 'post', tool: 'Read', timestamp: 5200 } as HookEvent,
      ]);

      expect(records).toMatchObject([
        { sessionId: 'sess-b', timestamp: 5010, durationMs: 90 },
        { sessionId: 'sess-a', timestamp: 5000, durationMs: 200 },
      ]);
      expect(processor.pendingCount).toBe(0);
    });
  });

  describe('a call whose pre was already counted unpaired', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('amends the timeout record of a call longer than the orphan timeout', () => {
      const onRecordAmend = jest.fn();
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onRecordAmend,
        pollIntervalMs: 1000,
      });
      processor.start();
      store.appendToBuffer(makePreEvent({ toolUseId: 'toolu_slow', timestamp: Date.now() }));

      jest.advanceTimersByTime(61_000);
      expect(records.map((r) => r.errorType)).toEqual(['timeout']);

      store.appendToBuffer(makePostEvent({ toolUseId: 'toolu_slow', timestamp: Date.now() }));
      jest.advanceTimersByTime(1_000);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(onRecordAmend).toHaveBeenCalledWith(
        expect.objectContaining({ id: records[0]!.id, success: true, durationMs: 61_000 }),
      );
    });

    it.each([
      [61_000, 1],
      [125_000, 2],
    ])(
      'matches a post without a toolUseId to a timed-out pre only within a window (post at %i ms)',
      (postAfterMs, recordCount) => {
        const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
        const start = Date.now();
        processor.start();
        processor.processEvents([
          { mode: 'pre', tool: 'Read', timestamp: start, sessionId: 'sess-001' } as HookEvent,
        ]);

        jest.advanceTimersByTime(postAfterMs);
        processor.processEvents([
          {
            mode: 'post',
            tool: 'Read',
            timestamp: Date.now(),
            sessionId: 'sess-001',
          } as HookEvent,
        ]);
        processor.stop();

        expect(records).toHaveLength(recordCount);
        expect(records[0]!.errorType).toBe('timeout');
      },
    );

    it('waits out a Bash call that the user approved after 4 minutes and that ran 8', () => {
      const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
      processor.start();
      const bash = { tool: 'Bash', toolUseId: 'toolu_bash', timestamp: Date.now() };
      processor.processEvents([makePreEvent(bash), { mode: 'permission_request', ...bash }]);
      jest.advanceTimersByTime(720_000);
      processor.processEvents([makePostEvent({ ...bash, timestamp: Date.now() })]);
      processor.stop();

      expect(records).toMatchObject([{ success: true, durationMs: 720_000 }]);
    });

    it.each([
      ['Agent', true, 33],
      ['Task', true, 33],
      ['Task', false, 25],
    ])(
      'waits out a %s call (prompted: %s) whose post comes after %i minutes',
      (tool, prompted, minutes) => {
        const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
        processor.start();
        const call = { tool, toolUseId: 'toolu_long', timestamp: Date.now() };
        processor.processEvents([makePreEvent(call)]);
        if (prompted) processor.processEvents([{ mode: 'permission_request', ...call }]);
        jest.advanceTimersByTime(minutes * 60_000);
        processor.processEvents([makePostEvent({ ...call, timestamp: Date.now() })]);
        processor.stop();

        expect(records).toMatchObject([{ success: true, durationMs: minutes * 60_000 }]);
      },
    );

    it('records a 3-minute Agent call once, as a success with its duration', () => {
      const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
      processor.start();
      const start = Date.now();
      store.appendToBuffer(
        makePreEvent({ tool: 'Agent', toolUseId: 'toolu_agent', timestamp: start }),
      );
      jest.advanceTimersByTime(180_000);
      store.appendToBuffer(
        makePostEvent({ tool: 'Agent', toolUseId: 'toolu_agent', timestamp: start + 180_000 }),
      );
      jest.advanceTimersByTime(1_000);
      processor.stop();

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ success: true, durationMs: 180_000 });
    });

    it("pairs its own call in flight across replaceStore() and counts another session's once", () => {
      const processor = new HookEventProcessor({ store, onRecord, drainAllSessions: true });
      processor.processEvents([
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_swap', timestamp: 1000 }),
        makePreEvent({ toolUseId: 'toolu_other', sessionId: 'sess-other', timestamp: 1500 }),
      ]);

      processor.replaceStore(new LocalStore(tmpDir, 'sess-001'), false);
      expect(records).toMatchObject([{ sessionId: 'sess-other', errorType: 'timeout' }]);
      processor.processEvents([
        makePostEvent({ tool: 'Bash', toolUseId: 'toolu_swap', timestamp: 5000 }),
      ]);
      processor.persistCountedIdsOfSavedSessions(['sess-other']);
      processor.stop();
      const otherStore = new LocalStore(tmpDir, 'sess-other');
      const owner = new HookEventProcessor({ store: otherStore, onRecord });
      owner.processEvents([
        makePostEvent({ toolUseId: 'toolu_other', sessionId: 'sess-other', timestamp: 9500 }),
      ]);
      owner.stop();

      expect(records).toMatchObject([
        { toolUseId: 'toolu_other', sessionId: 'sess-other', errorType: 'timeout' },
        { toolUseId: 'toolu_swap', sessionId: 'sess-001', success: true, durationMs: 4000 },
      ]);
      expect(records).toHaveLength(2);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-other.jsonl'))).toBe(false);
    });

    it("counts another session's pre that only the swap's final drain reaches", () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        drainAllSessions: true,
        pollIntervalMs: 3_600_000,
      });
      processor.start();
      const pre = makePreEvent({ toolUseId: 'toolu_late', sessionId: 'sess-other' });
      appendToHookBuffer(resolve(tmpDir, 'buffer-sess-other.jsonl'), JSON.stringify(pre) + '\n');

      processor.replaceStore(new LocalStore(tmpDir, 'sess-001'), false);
      const atSwap = [...records];
      processor.stop();

      expect(atSwap).toMatchObject([{ toolUseId: 'toolu_late', errorType: 'timeout' }]);
    });

    it('keeps a pre with no session id pending across replaceStore()', () => {
      const processor = new HookEventProcessor({ store, onRecord, drainAllSessions: true });
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_unstamped', sessionId: undefined, timestamp: 1000 }),
      ]);

      processor.replaceStore(new LocalStore(tmpDir, 'sess-001'), false);
      expect(records).toEqual([]);
      processor.processEvents([
        makePostEvent({ toolUseId: 'toolu_unstamped', sessionId: undefined, timestamp: 2000 }),
      ]);
      processor.stop();

      expect(records).toMatchObject([{ success: true, durationMs: 1000 }]);
    });

    it("keeps another session's pre pending when the new store still drains every session", () => {
      const processor = new HookEventProcessor({ store, onRecord, drainAllSessions: true });
      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_other', sessionId: 'sess-other' }),
      ]);

      processor.replaceStore(new LocalStore(tmpDir), true);

      expect(records).toEqual([]);
      processor.stop();
    });

    it('keeps the other calls it counted unpaired when one is counted again', () => {
      const onRecordAmend = jest.fn();
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onRecordAmend,
        maxPendingEvents: 2,
      });
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_a' }), makePreEvent()]);
      processor.stop();
      processor.processEvents([makePreEvent()]);
      processor.stop();
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_a' })]);

      expect(onRecordAmend).toHaveBeenCalledWith(
        expect.objectContaining({ toolUseId: 'toolu_a', success: true }),
      );
    });

    it('counts a call in flight across a clean exit and restart once', () => {
      const first = new HookEventProcessor({ store: new LocalStore(tmpDir, 'sess-001'), onRecord });
      first.processEvents([makePreEvent({ toolUseId: 'toolu_exit' })]);
      first.stop();
      expect(records.map((r) => r.errorType)).toEqual(['timeout']);
      expect(store.hasCountedToolUseId('sess-001', 'toolu_exit')).toBe(false);
      first.persistCountedIdsOfSavedSessions(['sess-001']);

      const restarted = new HookEventProcessor({
        store: new LocalStore(tmpDir),
        drainAllSessions: true,
        onRecord,
      });
      restarted.processEvents([makePostEvent({ toolUseId: 'toolu_exit' })]);
      restarted.stop();

      expect(records).toHaveLength(1);
    });

    it('amends the record of a call once, however many posts repeat', () => {
      const onRecordAmend = jest.fn();
      const processor = new HookEventProcessor({ store, onRecord, onRecordAmend });
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_twice', timestamp: 1000 })]);
      processor.stop();
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_twice', timestamp: 2000 })]);
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_twice', timestamp: 2000 })]);

      expect(onRecordAmend).toHaveBeenCalledTimes(1);
    });

    it('writes a counted id to disk at one save, not again at the next', () => {
      const remember = jest.spyOn(store, 'rememberCountedToolUseIds');
      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_once' })]);
      processor.stop();
      processor.persistCountedIdsOfSavedSessions(['sess-001']);
      processor.persistCountedIdsOfSavedSessions(['sess-001']);

      expect(remember.mock.calls.map(([, ids]) => ids)).toEqual([['toolu_once'], []]);
    });

    it('marks every call it counted unpaired for a restart, past its in-memory cap', () => {
      const first = new HookEventProcessor({ store, onRecord, maxPendingEvents: 300 });
      const ids = ['toolu_a', ...Array.from({ length: 300 }, (_, i) => `toolu_${i}`)];
      first.processEvents(
        ids.map((toolUseId, i) => makePreEvent({ toolUseId, sessionId: i ? 'sess-b' : 'sess-a' })),
      );
      first.stop();
      first.persistCountedIdsOfSavedSessions(['sess-a', 'sess-b']);

      new HookEventProcessor({ store, onRecord }).processEvents([
        makePostEvent({ toolUseId: 'toolu_a', sessionId: 'sess-a' }),
        makePostEvent({ toolUseId: 'toolu_0', sessionId: 'sess-b' }),
      ]);
      expect(records.filter((r) => r.success).map((r) => r.toolUseId)).toEqual([]);
    });

    it('does not count a late post twice for an id evicted from the amend window', () => {
      const p = new HookEventProcessor({ store, onRecord, maxPendingEvents: 2 });
      p.processEvents(['a', 'b', 'c', 'd'].map((toolUseId) => makePreEvent({ toolUseId })));
      p.stop();
      p.processEvents([makePostEvent({ toolUseId: 'a' })]);
      expect(records.filter((r) => r.toolUseId === 'a')).toHaveLength(1);
    });

    it('retries a counted-file write that failed at the next save', () => {
      const first = new HookEventProcessor({ store, onRecord });
      first.processEvents([makePreEvent({ toolUseId: 'toolu_retry' })]);
      first.stop();
      const countedDir = resolve(tmpDir, 'counted');
      writeFileSync(countedDir, 'not a directory');

      first.persistCountedIdsOfSavedSessions(['sess-001']);
      expect(store.hasCountedToolUseId('sess-001', 'toolu_retry')).toBe(false);

      rmSync(countedDir);
      first.persistCountedIdsOfSavedSessions(['sess-001']);
      expect(store.hasCountedToolUseId('sess-001', 'toolu_retry')).toBe(true);
    });

    it('marks a swept timeout counted at the next save, before any stop', () => {
      const processor = new HookEventProcessor({ store, onRecord, pollIntervalMs: 1000 });
      processor.start();
      store.appendToBuffer(makePreEvent({ toolUseId: 'toolu_slow', timestamp: Date.now() }));
      jest.advanceTimersByTime(61_000);
      expect(records.map((r) => r.errorType)).toEqual(['timeout']);

      processor.persistCountedIdsOfSavedSessions(['sess-other']);
      expect(store.hasCountedToolUseId('sess-001', 'toolu_slow')).toBe(false);
      processor.persistCountedIdsOfSavedSessions(['sess-001']);
      expect(store.hasCountedToolUseId('sess-001', 'toolu_slow')).toBe(true);
      processor.stop();
    });

    it('takes the outcome of a late post and keeps the fields added at intake', () => {
      const late: ToolCallRecord = {
        id: 'r1',
        sessionId: 'sess-001',
        toolName: 'Read',
        toolUseId: 'toolu_1',
        timestamp: 1000,
        durationMs: 61_000,
        success: true,
      };
      const activeSkill = { name: 'review', source: 'tool', runId: 'run-1' } as const;
      const timedOut = {
        ...late,
        durationMs: null,
        success: false,
        errorType: 'timeout',
        activeSkill,
      };

      expect(amendRecord(timedOut, late)).toEqual({ ...late, activeSkill });
      expect(amendRecord(timedOut, { ...late, success: false, errorType: 'interrupted' })).toEqual({
        ...late,
        success: false,
        errorType: 'interrupted',
        activeSkill,
      });
    });

    it('still records a post that never had a pre', () => {
      const first = new HookEventProcessor({ store: new LocalStore(tmpDir, 'sess-001'), onRecord });
      first.processEvents([makePreEvent({ toolUseId: 'toolu_exit' })]);
      first.stop();

      const restarted = new HookEventProcessor({ store: new LocalStore(tmpDir), onRecord });
      restarted.processEvents([makePostEvent({ toolUseId: 'toolu_other' })]);
      restarted.stop();

      expect(records.map((r) => r.toolUseId)).toEqual(['toolu_exit', 'toolu_other']);
    });
  });

  describe('negative duration clamping', () => {
    it('clamps durationMs to 0 when post timestamp precedes pre timestamp', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ timestamp: 5000 }),
        makePostEvent({ timestamp: 4000 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.durationMs).toBe(0);
    });
  });

  describe('integration with LocalStore buffer', () => {
    it('drains and processes events from the buffer file', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Write events to the actual buffer file
      store.appendToBuffer(makePreEvent({ timestamp: 2000 }));
      store.appendToBuffer(makePostEvent({ timestamp: 2075 }));

      // Manually drain and process (simulating what poll() does)
      const events = store.drainBuffer();
      processor.processEvents(events);

      expect(records).toHaveLength(1);
      expect(records[0]!.durationMs).toBe(75);
      expect(records[0]!.success).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Pending map size cap
  // ---------------------------------------------------------------------------

  describe('pending map size cap', () => {
    it('does not exceed maxPendingEvents entries in the pending map', () => {
      const processor = new HookEventProcessor({ store, onRecord, maxPendingEvents: 5 });

      for (let i = 0; i < 10; i++) {
        processor.processEvents([makePreEvent({ toolUseId: `toolu_${i}`, timestamp: 1000 + i })]);
      }

      expect(processor.pendingCount).toBe(5);
    });

    it('evicts the oldest entry when the cap is reached', () => {
      const processor = new HookEventProcessor({ store, onRecord, maxPendingEvents: 3 });

      // Fill to cap with toolUseIds 0, 1, 2
      for (let i = 0; i < 3; i++) {
        processor.processEvents([makePreEvent({ toolUseId: `toolu_${i}`, timestamp: 1000 + i })]);
      }

      // Adding a 4th evicts toolu_0 (the oldest) and emits a synthetic timeout record
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_3', timestamp: 1003 })]);

      expect(processor.pendingCount).toBe(3);
      expect(records).toHaveLength(1);
      expect(records[0]!.errorType).toBe('timeout'); // eviction emits a timeout record

      processor.processEvents([makePostEvent({ toolUseId: 'toolu_0', timestamp: 2000 })]);
      expect(records).toHaveLength(1);

      // toolu_1 through toolu_3 still pair normally
      records.length = 0;
      for (let i = 1; i <= 3; i++) {
        processor.processEvents([makePostEvent({ toolUseId: `toolu_${i}`, timestamp: 2000 + i })]);
      }
      expect(records).toHaveLength(3);
      expect(records.every((r) => r.durationMs !== null)).toBe(true);
    });

    it('logs a warning when non-orphan eviction occurs', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        maxPendingEvents: 2,
        orphanTimeoutMs: 1000,
      });

      const now = Date.now();
      processor.processEvents([makePreEvent({ toolUseId: 'a', timestamp: now })]);
      processor.processEvents([makePreEvent({ toolUseId: 'b', timestamp: now })]);
      // Third event triggers eviction of non-orphan (since both a and b are fresh, not past 1000ms)
      processor.processEvents([makePreEvent({ toolUseId: 'c', timestamp: now })]);

      const output = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('Evicting non-orphan pre-event due to capacity overflow');
    });

    it('does not redact the evicted identifier value in the warning output', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        maxPendingEvents: 2,
        orphanTimeoutMs: 1000,
      });

      const now = Date.now();
      // 'a' is the oldest non-orphan pre-event and gets evicted when 'c' arrives.
      processor.processEvents([makePreEvent({ toolUseId: 'a', timestamp: now })]);
      processor.processEvents([makePreEvent({ toolUseId: 'b', timestamp: now })]);
      processor.processEvents([makePreEvent({ toolUseId: 'c', timestamp: now })]);

      const output = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('"a"');
      expect(output).not.toContain('***');
    });

    it('uses DEFAULT_MAX_PENDING (2000) when maxPendingEvents is not specified', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Fill to just under the default cap
      for (let i = 0; i < 2000; i++) {
        processor.processEvents([makePreEvent({ toolUseId: `toolu_${i}`, timestamp: 1000 + i })]);
      }

      expect(processor.pendingCount).toBe(2000);

      // Adding one more should evict the oldest and keep it at 2000
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_overflow', timestamp: 3001 })]);
      expect(processor.pendingCount).toBe(2000);
    }, 10_000);
  });

  describe('Signal handler lifecycle', () => {
    it('does not accumulate SIGTERM handlers across start/stop cycles', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
      });

      const initialListenerCount = process.listenerCount('SIGTERM');

      // First start/stop cycle
      processor.start();
      expect(process.listenerCount('SIGTERM')).toBe(initialListenerCount + 1);
      processor.stop();
      expect(process.listenerCount('SIGTERM')).toBe(initialListenerCount);

      // Second start/stop cycle — should not accumulate
      processor.start();
      expect(process.listenerCount('SIGTERM')).toBe(initialListenerCount + 1);
      processor.stop();
      expect(process.listenerCount('SIGTERM')).toBe(initialListenerCount);
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases: duplication, out-of-order arrivals, fallback collision
  // ---------------------------------------------------------------------------

  describe('duplicate pre-events / out-of-order arrivals', () => {
    it('second pre-event with same toolUseId overwrites the first; post pairs with the second', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ toolUseId: 'toolu_dup', timestamp: 1000, inputSize: 10 }),
        makePreEvent({ toolUseId: 'toolu_dup', timestamp: 1100, inputSize: 20 }),
        makePostEvent({ toolUseId: 'toolu_dup', timestamp: 1200 }),
      ]);

      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.toolUseId).toBe('toolu_dup');
      // Paired with the second pre (timestamp 1100), not the first
      expect(record.durationMs).toBe(100);
      expect(record.inputSizeBytes).toBe(20);
      expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('post arriving before its pre is orphaned; subsequent pre is not retroactively paired', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Post arrives first — no matching pre in pending
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_early', timestamp: 1050 })]);
      expect(records).toHaveLength(1);
      expect(records[0]!.durationMs).toBeNull();
      expect(records[0]!.toolUseId).toBe('toolu_early');
      expect(records[0]!.id).toMatch(/^[0-9a-f-]{36}$/);

      // Pre arrives later — queued in pending, NOT retroactively matched to the already-emitted orphan
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_early', timestamp: 1000 })]);
      expect(records).toHaveLength(1); // no second record emitted
      expect(processor.pendingCount).toBe(1);
    });

    it('two orphan posts with same tool and timestamp but no toolUseId produce two distinct records', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // No pre events — both posts are orphaned via the UUID fallback key
      processor.processEvents([
        {
          mode: 'post',
          tool: 'Bash',
          timestamp: 5000,
          outputSize: 100,
          success: true,
        } as HookEvent,
        {
          mode: 'post',
          tool: 'Bash',
          timestamp: 5000,
          outputSize: 200,
          success: true,
        } as HookEvent,
      ]);

      expect(records).toHaveLength(2);
      expect(records[0]!.durationMs).toBeNull();
      expect(records[1]!.durationMs).toBeNull();
      // Both records must have unique IDs
      expect(records[0]!.id).not.toBe(records[1]!.id);
      // Fallback toolUseId (built from UUID) must also be unique
      expect(records[0]!.toolUseId).not.toBe(records[1]!.toolUseId);
    });
  });

  describe('Eviction logic — orphans vs non-orphans', () => {
    it('evicts orphans before non-orphans when at capacity', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        maxPendingEvents: 3,
        orphanTimeoutMs: 100,
      });

      const now = Date.now();

      // Add entry 1: fresh (will not be orphaned)
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_fresh', timestamp: now })]);

      // Add entry 2: old (already orphaned by 100ms)
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_old', timestamp: now - 150 })]);

      // Add entry 3: mid-age (just under orphan threshold)
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_mid', timestamp: now - 50 })]);

      expect(processor.pendingCount).toBe(3);

      // Add entry 4: this should trigger eviction of the oldest (toolu_old)
      processor.processEvents([makePreEvent({ toolUseId: 'toolu_newest', timestamp: now })]);

      expect(processor.pendingCount).toBe(3);

      // The old entry should be gone, and the fresh ones should remain
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_fresh' })]);
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_mid' })]);
      processor.processEvents([makePostEvent({ toolUseId: 'toolu_newest' })]);

      // Should have 4 records: 1 timeout for the evicted old entry + 3 successful completions
      expect(records).toHaveLength(4);
      const timeoutRecord = records.find((r) => r.errorType === 'timeout');
      expect(timeoutRecord).toBeDefined();
      expect(timeoutRecord!.toolUseId).toBe('toolu_old');
      const completions = records.filter((r) => r.errorType !== 'timeout');
      expect(completions).toHaveLength(3);
    });
  });

  describe('token events', () => {
    it('dispatches token events to onTokenEvent callback', () => {
      const tokenEvents: unknown[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onTokenEvent: (event) => {
          tokenEvents.push(event);
        },
      });

      const tokenEvent: HookEvent = {
        mode: 'token',
        tool: '',
        timestamp: 5000,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 50000,
        cacheCreationTokens: 3000,
        model: 'claude-opus-4-6',
        sessionId: 'sess-001',
      };

      processor.processEvents([tokenEvent]);

      expect(tokenEvents).toHaveLength(1);
      expect(tokenEvents[0]).toMatchObject({
        mode: 'token',
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 50000,
        cacheCreationTokens: 3000,
        model: 'claude-opus-4-6',
        sessionId: 'sess-001',
      });
      expect(records).toHaveLength(0);
    });

    // The extension reports the SDK's apiCallId; the session watcher reads the same id from the log.
    it.each([[[0, 1]], [[1, 0]]])(
      'counts a call once when the SDK extension and the session watcher both report it %j',
      (order) => {
        const tokenEvents: unknown[] = [];
        const processor = new HookEventProcessor({
          store,
          onRecord,
          onTokenEvent: (event) => {
            tokenEvents.push(event);
          },
        });
        const [record] = usageRecordsOf(loadSessionStateFixture('terminal-single-call'));
        const { usage } = record!.data;
        const lines = [
          mapAssistantUsageEvent(
            { ...usage, apiCallId: usage.accounting.usageId },
            'sess-001',
            5000,
          )!,
          toSessionUsageLine(parseSessionUsageRecord(record)!, 'sess-001'),
        ];

        processor.processEvents(order!.map((i) => lines[i]!) as unknown as HookEvent[]);

        expect(tokenEvents).toHaveLength(1);
        expect(tokenEvents[0]).toMatchObject({
          inputTokens: 4,
          cacheReadTokens: 17201,
          cacheCreationTokens: 9382,
        });
      },
    );

    it.each([
      ['transcript', undefined, 'claude-code'],
      ['copilot-usage', undefined, 'copilot'],
      ['copilot-sdk-usage', undefined, 'copilot'],
      ['copilot-app-usage', undefined, 'copilot-app'],
      ['copilot-session-usage', undefined, 'copilot'],
      ['copilot-usage', 'cursor', 'cursor'],
      ['unknown-source', undefined, undefined],
      ['constructor', undefined, undefined],
      ['__proto__', undefined, undefined],
      ['toString', undefined, undefined],
    ])('a %s token line with stamp %s gets platform %s', (tool, stamp, expected) => {
      const tokenEvents: Array<{ platform?: string }> = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onTokenEvent: (event) => {
          tokenEvents.push(event);
        },
      });

      processor.processEvents([
        {
          mode: 'token',
          tool,
          timestamp: 5000,
          inputTokens: 1,
          outputTokens: 1,
          sessionId: 'sess-001',
          ...(stamp !== undefined && { platform: stamp }),
        },
      ]);

      expect(tokenEvents[0].platform).toBe(expected);
    });

    const selfReport = {
      mode: 'self_report',
      tool: 'nr_observe_report_tokens',
      timestamp: Date.now(),
      sessionId: 'conv-1',
      reportId: 'r-12345678',
      model: 'claude-sonnet-4-6',
      inputTokens: 10,
      outputTokens: 20,
      thinkingTokens: 30,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      platform: 'cursor',
    } as const;

    it('hands a self-report to onSelfReport once and never to onTokenEvent', () => {
      const onTokenEvent = jest.fn();
      const onSelfReport = jest.fn();
      const processor = new HookEventProcessor({ store, onRecord, onTokenEvent, onSelfReport });
      const reusedId = { ...selfReport, inputTokens: 11 };

      processor.processEvents([selfReport, selfReport, reusedId]);

      expect(onTokenEvent).not.toHaveBeenCalled();
      expect(onSelfReport.mock.calls).toEqual([[selfReport], [reusedId]]);
    });

    it('drops a self-report with a bad model, keeps a plausible timestamp and dates the rest at drain time', () => {
      const now = 1_800_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      const minute = 60_000;
      const day = 24 * 60 * minute;
      const onSelfReport = jest.fn<(e: { reportId: string; timestamp: number }) => void>();
      const processor = new HookEventProcessor({ store, onRecord, onSelfReport });
      const at = (reportId: string, timestamp: unknown, model: string = selfReport.model) => ({
        ...selfReport,
        reportId,
        model,
        timestamp: timestamp as number,
      });

      try {
        processor.processEvents([
          at('r-bad-model', now, 'bad model!'),
          at('r-old-kept', now - 29 * day),
          at('r-too-old1', now - 31 * day),
          at('r-ahead-ok', now + 4 * minute),
          at('r-too-late', now + 6 * minute),
          at('r-not-num1', 'soon'),
        ]);
      } finally {
        nowSpy.mockRestore();
      }

      const timestamps = onSelfReport.mock.calls.map(([e]) => [e.reportId, e.timestamp]);
      expect(timestamps).toEqual([
        ['r-old-kept', now - 29 * day],
        ['r-too-old1', now],
        ['r-ahead-ok', now + 4 * minute],
        ['r-too-late', now],
        ['r-not-num1', now],
      ]);
    });

    it('hands a self-report on once even when its callback threw partway, with counts clamped', () => {
      const onSelfReport = jest.fn().mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const processor = new HookEventProcessor({ store, onRecord, onSelfReport });
      const oversized = { ...selfReport, inputTokens: 1e12 };

      processor.processEvents([oversized, oversized]);

      expect(onSelfReport.mock.calls).toEqual([[{ ...oversized, inputTokens: 10_000_000 }]]);
    });

    it('does not error when onTokenEvent is not provided', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
      });

      const tokenEvent: HookEvent = {
        mode: 'token',
        tool: '',
        timestamp: 5000,
        inputTokens: 500,
        outputTokens: 100,
        model: 'claude-opus-4-6',
      };

      expect(() => processor.processEvents([tokenEvent])).not.toThrow();
      expect(records).toHaveLength(0);
    });

    it('deduplicates two token events sharing the same sessionId + messageId', () => {
      const tokenEvents: unknown[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onTokenEvent: (event) => {
          tokenEvents.push(event);
        },
      });

      const tokenEvent: HookEvent = {
        mode: 'token',
        tool: '',
        timestamp: 5000,
        inputTokens: 1000,
        outputTokens: 200,
        model: 'claude-opus-4-6',
        sessionId: 'sess-001',
        messageId: 'msg_abc123',
      };

      // Simulates a cursor replay after a crash mid-emit re-delivering the
      // same transcript turn a second time.
      processor.processEvents([tokenEvent, { ...tokenEvent }]);

      expect(tokenEvents).toHaveLength(1);
    });

    it('does not dedupe token events that have no messageId', () => {
      const tokenEvents: unknown[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onTokenEvent: (event) => {
          tokenEvents.push(event);
        },
      });

      const tokenEvent: HookEvent = {
        mode: 'token',
        tool: '',
        timestamp: 5000,
        inputTokens: 1000,
        outputTokens: 200,
        model: 'claude-opus-4-6',
        sessionId: 'sess-001',
      };

      processor.processEvents([tokenEvent, { ...tokenEvent }]);

      expect(tokenEvents).toHaveLength(2);
    });

    it("does not let one session evict another session's dedup entries", () => {
      const tokenEvents: unknown[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onTokenEvent: (event) => {
          tokenEvents.push(event);
        },
      });

      const makeTokenEvent = (sessionId: string, messageId: string): HookEvent => ({
        mode: 'token',
        tool: '',
        timestamp: 5000,
        inputTokens: 100,
        outputTokens: 20,
        model: 'claude-opus-4-6',
        sessionId,
        messageId,
      });

      // Session A delivers a handful of token events, including 'a-0'.
      for (let i = 0; i < 10; i++) {
        processor.processEvents([makeTokenEvent('session-a', `a-${i}`)]);
      }

      // Session B alone delivers more unique messageIds than the OLD global
      // ring's total 4096-entry cap. Under the old single shared ring, this
      // would have evicted session A's 'a-0' long before B finished, purely
      // because A and B shared one FIFO order array.
      for (let i = 0; i < 4100; i++) {
        processor.processEvents([makeTokenEvent('session-b', `b-${i}`)]);
      }

      // Re-delivering session A's first messageId (a re-read after a crash
      // mid-write, the scenario this ring exists for) must still be
      // recognized as a duplicate and dropped, not accepted as new — proving
      // session B's growth never touched session A's own ring.
      tokenEvents.length = 0;
      processor.processEvents([makeTokenEvent('session-a', 'a-0')]);
      expect(tokenEvents).toHaveLength(0);
    });
  });

  describe('replaceStore()', () => {
    it('swaps the underlying store — onRecord fires for events from the new store', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // Process events against the original store.
      processor.processEvents([
        makePreEvent({ toolUseId: 'tu_orig', sessionId: 'sess-orig' }),
        makePostEvent({ toolUseId: 'tu_orig', sessionId: 'sess-orig' }),
      ]);
      expect(records).toHaveLength(1);
      expect(records[0]!.sessionId).toBe('sess-orig');

      // Create a second store and hot-swap.
      const dir2 = resolve(tmpDir, 'store2');
      mkdirSync(dir2, { recursive: true });
      const store2 = new LocalStore(dir2);
      store2.initialize();

      // replaceStore() stops + swaps + restarts internally (no polling in this
      // test, so we stop immediately and drive via processEvents).
      processor.replaceStore(store2, false);
      processor.stop();

      // Callback still wired — events processed after the swap produce records.
      processor.processEvents([
        makePreEvent({ toolUseId: 'tu_new', sessionId: 'sess-new' }),
        makePostEvent({ toolUseId: 'tu_new', sessionId: 'sess-new' }),
      ]);
      const newStoreRecords = records.filter((r) => r.sessionId === 'sess-new');
      expect(newStoreRecords).toHaveLength(1);
    });

    it('stop/start sequence does not drop the onRecord callback', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      // First call through the original store.
      processor.processEvents([
        makePreEvent({ toolUseId: 'tu_a', sessionId: 'sess-a' }),
        makePostEvent({ toolUseId: 'tu_a', sessionId: 'sess-a' }),
      ]);
      expect(records.filter((r) => r.sessionId === 'sess-a')).toHaveLength(1);

      const dir2 = resolve(tmpDir, 'store2c');
      mkdirSync(dir2, { recursive: true });
      const store2 = new LocalStore(dir2);
      store2.initialize();
      processor.replaceStore(store2, false);
      processor.stop();

      // Second call after swap — both batches must be present.
      processor.processEvents([
        makePreEvent({ toolUseId: 'tu_b', sessionId: 'sess-b' }),
        makePostEvent({ toolUseId: 'tu_b', sessionId: 'sess-b' }),
      ]);
      expect(records.filter((r) => r.sessionId === 'sess-a')).toHaveLength(1);
      expect(records.filter((r) => r.sessionId === 'sess-b')).toHaveLength(1);
    });
  });

  describe('admitRecord and replayRecord', () => {
    const agentCall = (toolUseId: string, sessionId: string): HookEvent[] => [
      makePreEvent({ tool: 'Agent', toolUseId, sessionId }),
      makePostEvent({ tool: 'Agent', toolUseId, sessionId }),
    ];

    it('keeps a record admitRecord refuses from onRecord and onWorkflowAgent', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: (record) => workflowRecords.push(record),
        admitRecord: (record) => (record.sessionId === 'sess-own' ? record : null),
      });

      processor.processEvents([
        ...agentCall('tu_other', 'sess-other'),
        ...agentCall('tu_own', 'sess-own'),
      ]);

      expect(records.map((r) => r.toolUseId)).toEqual(['tu_own']);
      expect(workflowRecords.map((r) => r.toolUseId)).toEqual(['tu_own']);
    });

    it('hands on the record admitRecord returns', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        admitRecord: (record) => ({ ...record, agentType: 'reviewer' }),
      });

      processor.processEvents(agentCall('tu_1', 'sess-own'));

      expect(records[0]!.agentType).toBe('reviewer');
    });

    it('replays a record to onRecord and onWorkflowAgent without asking admitRecord again', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const admitted: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: (record) => workflowRecords.push(record),
        admitRecord: (record) => {
          admitted.push(record);
          return null;
        },
      });
      processor.processEvents(agentCall('tu_held', 'sess-own'));

      processor.replayRecord(admitted[0]!);

      expect(admitted).toHaveLength(1);
      expect(records.map((r) => r.toolUseId)).toEqual(['tu_held']);
      expect(workflowRecords.map((r) => r.toolUseId)).toEqual(['tu_held']);
    });

    it('keeps the late post of a timed-out call admitRecord refused from onWorkflowAgent', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const onRecordAmend = jest.fn();
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onRecordAmend,
        drainAllSessions: true,
        onWorkflowAgent: (record) => workflowRecords.push(record),
        admitRecord: (record) => (record.sessionId === 'sess-001' ? record : null),
      });
      processor.processEvents([
        makePreEvent({ tool: 'Agent', toolUseId: 'tu_other', sessionId: 'sess-other' }),
        makePreEvent({ tool: 'Agent', toolUseId: 'tu_own', sessionId: 'sess-001' }),
      ]);
      processor.stop();

      processor.processEvents([
        makePostEvent({ tool: 'Agent', toolUseId: 'tu_other', sessionId: 'sess-other' }),
        makePostEvent({ tool: 'Agent', toolUseId: 'tu_own', sessionId: 'sess-001' }),
      ]);

      expect(onRecordAmend).toHaveBeenCalledTimes(2);
      expect(workflowRecords.map((r) => [r.toolUseId, r.errorType ?? null])).toEqual([
        ['tu_own', 'timeout'],
        ['tu_own', null],
      ]);
    });
  });

  describe('onWorkflowAgent callback', () => {
    it('fires for paired records with toolName === "Agent"', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: (record) => {
          workflowRecords.push(record);
        },
      });

      processor.processEvents([
        makePreEvent({
          tool: 'Agent',
          toolUseId: 'toolu_agent_1',
          timestamp: 1000,
        }),
        makePostEvent({
          tool: 'Agent',
          toolUseId: 'toolu_agent_1',
          timestamp: 1500,
        }),
      ]);

      expect(workflowRecords).toHaveLength(1);
      expect(workflowRecords[0]!.toolName).toBe('Agent');
      expect(workflowRecords[0]!.toolUseId).toBe('toolu_agent_1');
      expect(workflowRecords[0]!.durationMs).toBe(500);
      // Same record reference is also delivered to onRecord
      expect(records).toHaveLength(1);
      expect(records[0]!.id).toBe(workflowRecords[0]!.id);
    });

    it('does NOT fire for non-Agent records', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: (record) => {
          workflowRecords.push(record);
        },
      });

      processor.processEvents([
        makePreEvent({ tool: 'Read', toolUseId: 'toolu_read', timestamp: 1000 }),
        makePostEvent({ tool: 'Read', toolUseId: 'toolu_read', timestamp: 1100 }),
        makePreEvent({ tool: 'Bash', toolUseId: 'toolu_bash', timestamp: 1200 }),
        makePostEvent({ tool: 'Bash', toolUseId: 'toolu_bash', timestamp: 1300 }),
      ]);

      expect(records).toHaveLength(2);
      expect(workflowRecords).toHaveLength(0);
    });

    it('also fires for orphaned-post Agent records (durationMs === null)', () => {
      const workflowRecords: ToolCallRecord[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: (record) => {
          workflowRecords.push(record);
        },
      });

      // Post arrives without a matching pre — an orphaned Agent post still
      // produces a ToolCallRecord and should reach the workflow tracker.
      processor.processEvents([
        makePostEvent({ tool: 'Agent', toolUseId: 'toolu_orphan_agent', timestamp: 2000 }),
      ]);

      expect(workflowRecords).toHaveLength(1);
      expect(workflowRecords[0]!.toolName).toBe('Agent');
      expect(workflowRecords[0]!.durationMs).toBeNull();
    });

    it('fires for the amended record of an Agent call that outran its TTL', () => {
      jest.useFakeTimers();
      try {
        const workflowRecords: ToolCallRecord[] = [];
        const processor = new HookEventProcessor({
          store,
          onRecord,
          onRecordAmend: () => {},
          onWorkflowAgent: (record) => workflowRecords.push(record),
          pollIntervalMs: 1000,
        });
        processor.start();
        const start = Date.now();
        processor.processEvents([
          makePreEvent({ tool: 'Agent', toolUseId: 'toolu_long_agent', timestamp: start }),
        ]);
        jest.advanceTimersByTime(31 * 60_000);
        processor.processEvents([
          makePostEvent({ tool: 'Agent', toolUseId: 'toolu_long_agent', timestamp: Date.now() }),
        ]);

        expect(records).toHaveLength(1);
        expect(workflowRecords.map((r) => [r.toolUseId, r.success, r.durationMs])).toEqual([
          ['toolu_long_agent', false, null],
          ['toolu_long_agent', true, 31 * 60_000],
        ]);
        processor.stop();
      } finally {
        jest.useRealTimers();
      }
    });

    it('swallows errors from the callback so the main pipeline keeps emitting', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord,
        onWorkflowAgent: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          makePreEvent({ tool: 'Agent', toolUseId: 'toolu_x', timestamp: 1000 }),
          makePostEvent({ tool: 'Agent', toolUseId: 'toolu_x', timestamp: 1100 }),
        ]),
      ).not.toThrow();

      // onRecord still received the record
      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Agent');
    });

    it('is a no-op when not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'Agent', toolUseId: 'toolu_a', timestamp: 1000 }),
        makePostEvent({ tool: 'Agent', toolUseId: 'toolu_a', timestamp: 1100 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Agent');
    });
  });

  describe('PRD subagent_token + observability_health branches', () => {
    it('routes mode:subagent_token entries through onSubagentTurn', () => {
      const turns: import('./event-processor.js').SubagentTurnEvent[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSubagentTurn: (t) => turns.push(t),
      });

      processor.processEvents([
        {
          mode: 'subagent_token' as const,
          tool: 'subagent',
          timestamp: 1700000000000,
          sessionId: 'sess-1',
          agentId: 'a1234567890abcdef',
          workflowRunId: 'wf_abc12345-6dd',
          messageId: 'msg_1',
          turnUuid: 'u1',
          model: 'claude-opus-4-7',
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 1000,
          cacheCreationTokens: 200,
          reasoningTokens: 0,
          stopReason: 'end_turn',
          schemaFingerprint: 'fp',
        } as HookEvent,
      ]);
      expect(turns).toHaveLength(1);
      expect(turns[0].agentId).toBe('a1234567890abcdef');
      expect(turns[0].workflowRunId).toBe('wf_abc12345-6dd');
      expect(turns[0].inputTokens).toBe(100);
    });

    it('passes toolUseIds through from the buffer event to onSubagentTurn', () => {
      const turns: import('./event-processor.js').SubagentTurnEvent[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSubagentTurn: (t) => turns.push(t),
      });

      processor.processEvents([
        {
          mode: 'subagent_token' as const,
          tool: 'subagent',
          timestamp: 1700000000000,
          sessionId: 'sess-1',
          agentId: 'a1234567890abcdef',
          workflowRunId: null,
          messageId: 'msg_1',
          turnUuid: 'u1',
          model: 'claude-opus-4-7',
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 1000,
          cacheCreationTokens: 200,
          reasoningTokens: 0,
          stopReason: 'end_turn',
          schemaFingerprint: 'fp',
          toolUseIds: ['toolu_abc'],
        } as HookEvent,
      ]);

      expect(turns).toHaveLength(1);
      expect(turns[0].toolUseIds).toEqual(['toolu_abc']);
    });

    it('passes a valid agentType through to onSubagentTurn and drops invalid ones', () => {
      const turns: import('./event-processor.js').SubagentTurnEvent[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSubagentTurn: (t) => turns.push(t),
      });
      const base = {
        mode: 'subagent_token' as const,
        tool: 'subagent',
        timestamp: 1700000000000,
        sessionId: 'sess-1',
        agentId: 'a1234567890abcdef',
        workflowRunId: null,
        turnUuid: 'u1',
        model: 'claude-opus-4-7',
      };

      processor.processEvents([
        { ...base, messageId: 'msg_1', agentType: 'Explore' } as HookEvent,
        { ...base, messageId: 'msg_2', agentType: '' } as HookEvent,
        { ...base, messageId: 'msg_3', agentType: 42 } as unknown as HookEvent,
        { ...base, messageId: 'msg_4', agentType: 'x'.repeat(500) } as HookEvent,
        { ...base, messageId: 'msg_5' } as HookEvent,
      ]);

      expect(turns.map((t) => t.agentType)).toEqual([
        'Explore',
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it('dedups subagent_token entries by (agentId, messageId)', () => {
      const turns: import('./event-processor.js').SubagentTurnEvent[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSubagentTurn: (t) => turns.push(t),
      });
      const event: HookEvent = {
        mode: 'subagent_token',
        tool: 'subagent',
        timestamp: 1700000000000,
        sessionId: 'sess-1',
        agentId: 'a1234567890abcdef',
        workflowRunId: null,
        messageId: 'msg_1',
        turnUuid: 'u1',
        model: 'claude-opus-4-7',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        stopReason: 'end_turn',
        schemaFingerprint: 'fp',
      };
      processor.processEvents([event, event]);
      expect(turns).toHaveLength(1);
    });

    it('routes mode:observability_health entries through onObservabilityHealth', () => {
      const frames: import('./event-processor.js').ObservabilityHealthFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onObservabilityHealth: (f) => frames.push(f),
      });
      processor.processEvents([
        {
          mode: 'observability_health',
          tool: 'observability_health',
          timestamp: 1700000000000,
          watcher: 'subagent',
          filesWatched: 3,
          linesRead: 27,
          bytesRead: 81920,
          parseErrors: 0,
          schemaDrifts: 0,
          lastError: null,
          event: 'discovered_workflow',
          workflowRunId: 'wf_abc12345-6dd',
        } as HookEvent,
      ]);
      expect(frames).toHaveLength(1);
      expect(frames[0].watcher).toBe('subagent');
      expect(frames[0].event).toBe('discovered_workflow');
      expect(frames[0].workflowRunId).toBe('wf_abc12345-6dd');
    });

    it('swallows errors in onSubagentTurn callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSubagentTurn: () => {
          throw new Error('boom');
        },
      });
      expect(() =>
        processor.processEvents([
          {
            mode: 'subagent_token',
            tool: 'subagent',
            timestamp: 1700000000000,
            sessionId: 'sess-1',
            agentId: 'a1234567890abcdef',
            workflowRunId: null,
            messageId: 'msg_x',
            turnUuid: 'u',
            model: 'claude-opus-4-7',
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            stopReason: 'end_turn',
            schemaFingerprint: 'fp',
          } as HookEvent,
        ]),
      ).not.toThrow();
    });
  });

  describe('mode: workflow_run', () => {
    function makeWorkflowRunEvent(overrides?: Partial<Omit<HookEvent, 'mode'>>): HookEvent {
      return {
        mode: 'workflow_run',
        tool: 'workflow_run',
        timestamp: 1700000000000,
        workflowRunId: 'wf_abc12345-6dd',
        status: 'completed',
        durationMs: 5000,
        totalTokens: 1234,
        agentCount: 3,
        workflowName: 'my-workflow',
        phases: ['phase-1', 'phase-2'],
        workflowProgress: [],
        parentSessionId: 'sess-1',
        ...overrides,
      } as HookEvent;
    }

    it('dedups by (workflowRunId, timestamp) — fires onWorkflowRun exactly once', () => {
      const runs: import('../storage/types.js').WorkflowRunEvent[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onWorkflowRun: (event) => runs.push(event),
      });
      const event = makeWorkflowRunEvent();

      processor.processEvents([event, event]);

      expect(runs).toHaveLength(1);
      expect(runs[0].workflowRunId).toBe('wf_abc12345-6dd');
    });

    it('swallows errors from a throwing onWorkflowRun callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onWorkflowRun: () => {
          throw new Error('boom');
        },
      });

      expect(() => processor.processEvents([makeWorkflowRunEvent()])).not.toThrow();
    });
  });

  describe('mode: api_failure', () => {
    it('routes mode:api_failure entries through onApiFailure with the raw error type unmapped', () => {
      const frames: import('./event-processor.js').ApiFailureFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onApiFailure: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'api_failure',
          tool: 'api_failure',
          errorType: 'overloaded',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      // rawErrorType must stay the raw Claude Code string — mapping to ApiErrorType
      // happens downstream, not in event-processor.ts.
      expect(frames[0].rawErrorType).toBe('overloaded');
      expect(frames[0].sessionId).toBe('s1');
      expect(frames[0].timestamp).toBe(1700000000000);
    });

    it('carries errorDetails and lastAssistantMessage through when present', () => {
      const frames: import('./event-processor.js').ApiFailureFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onApiFailure: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'api_failure',
          tool: 'api_failure',
          errorType: 'rate_limit',
          errorDetails: '429 Too Many Requests',
          lastAssistantMessage: 'API Error: Rate limit reached',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].errorDetails).toBe('429 Too Many Requests');
      expect(frames[0].lastAssistantMessage).toBe('API Error: Rate limit reached');
    });

    it('defaults sessionId to null when absent', () => {
      const frames: import('./event-processor.js').ApiFailureFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onApiFailure: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'api_failure',
          tool: 'api_failure',
          errorType: 'unknown',
          timestamp: 1700000000000,
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].sessionId).toBeNull();
    });

    it('swallows errors from a throwing onApiFailure callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onApiFailure: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          {
            mode: 'api_failure',
            tool: 'api_failure',
            errorType: 'rate_limit',
            timestamp: 1700000000000,
            sessionId: 's1',
          } as HookEvent,
        ]),
      ).not.toThrow();
    });

    it('is a no-op when onApiFailure is not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      expect(() =>
        processor.processEvents([
          {
            mode: 'api_failure',
            tool: 'api_failure',
            errorType: 'rate_limit',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
      expect(records).toHaveLength(0);
    });
  });

  describe('mode: session_start', () => {
    it('routes mode:session_start entries through onSessionStart with all resume fields', () => {
      const frames: import('./event-processor.js').SessionStartFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSessionStart: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'session_start',
          tool: 'session_start',
          source: 'resume',
          secondsSinceLastResponse: 5400,
          contextTokens: 182340,
          promptCacheLikelyExpired: true,
          estimatedCacheWriteUsd: 1.1396,
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].source).toBe('resume');
      expect(frames[0].secondsSinceLastResponse).toBe(5400);
      expect(frames[0].contextTokens).toBe(182340);
      expect(frames[0].promptCacheLikelyExpired).toBe(true);
      expect(frames[0].estimatedCacheWriteUsd).toBeCloseTo(1.1396);
      expect(frames[0].sessionId).toBe('s1');
    });

    it('defaults sessionId to null when absent', () => {
      const frames: import('./event-processor.js').SessionStartFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSessionStart: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'session_start',
          tool: 'session_start',
          source: 'startup',
          timestamp: 1700000000000,
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].sessionId).toBeNull();
      expect(frames[0].secondsSinceLastResponse).toBeUndefined();
    });

    it('swallows errors from a throwing onSessionStart callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onSessionStart: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          {
            mode: 'session_start',
            tool: 'session_start',
            source: 'resume',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
    });

    it('is a no-op when onSessionStart is not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      expect(() =>
        processor.processEvents([
          {
            mode: 'session_start',
            tool: 'session_start',
            source: 'resume',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
      expect(records).toHaveLength(0);
    });
  });

  describe('mode: instructions_loaded', () => {
    it('routes mode:instructions_loaded entries through onInstructionsLoaded', () => {
      const frames: import('./event-processor.js').InstructionsLoadedFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onInstructionsLoaded: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'instructions_loaded',
          tool: 'instructions_loaded',
          filePath: '/Users/test/project/CLAUDE.md',
          memoryType: 'Project',
          loadReason: 'session_start',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].filePath).toBe('/Users/test/project/CLAUDE.md');
      expect(frames[0].memoryType).toBe('Project');
      expect(frames[0].loadReason).toBe('session_start');
      expect(frames[0].sessionId).toBe('s1');
    });

    it('defaults sessionId to null when absent', () => {
      const frames: import('./event-processor.js').InstructionsLoadedFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onInstructionsLoaded: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'instructions_loaded',
          tool: 'instructions_loaded',
          filePath: '/Users/test/project/CLAUDE.md',
          timestamp: 1700000000000,
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].sessionId).toBeNull();
    });

    it('swallows errors from a throwing onInstructionsLoaded callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onInstructionsLoaded: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          {
            mode: 'instructions_loaded',
            tool: 'instructions_loaded',
            filePath: '/Users/test/project/CLAUDE.md',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
    });

    it('is a no-op when onInstructionsLoaded is not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      expect(() =>
        processor.processEvents([
          {
            mode: 'instructions_loaded',
            tool: 'instructions_loaded',
            filePath: '/Users/test/project/CLAUDE.md',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
      expect(records).toHaveLength(0);
    });
  });

  describe('mode: model_switch', () => {
    it('routes mode:model_switch entries through onModelSwitch with all fields', () => {
      const frames: import('./event-processor.js').ModelSwitchFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onModelSwitch: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'model_switch',
          tool: 'model_switch',
          fromModel: 'claude-sonnet-5',
          toModel: 'claude-opus-5',
          requestedModel: 'opus',
          source: 'command',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].fromModel).toBe('claude-sonnet-5');
      expect(frames[0].toModel).toBe('claude-opus-5');
      expect(frames[0].requestedModel).toBe('opus');
      expect(frames[0].source).toBe('command');
      expect(frames[0].sessionId).toBe('s1');
    });

    it('defaults sessionId to null when absent', () => {
      const frames: import('./event-processor.js').ModelSwitchFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onModelSwitch: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'model_switch',
          tool: 'model_switch',
          fromModel: 'claude-sonnet-5',
          toModel: 'claude-opus-5',
          timestamp: 1700000000000,
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].sessionId).toBeNull();
    });

    it('swallows errors from a throwing onModelSwitch callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onModelSwitch: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          {
            mode: 'model_switch',
            tool: 'model_switch',
            fromModel: 'claude-sonnet-5',
            toModel: 'claude-opus-5',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
    });

    it('is a no-op when onModelSwitch is not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      expect(() =>
        processor.processEvents([
          {
            mode: 'model_switch',
            tool: 'model_switch',
            fromModel: 'claude-sonnet-5',
            toModel: 'claude-opus-5',
            timestamp: 1700000000000,
          } as HookEvent,
        ]),
      ).not.toThrow();
      expect(records).toHaveLength(0);
    });
  });

  describe('mode: user_prompt_submit / stop (turn/task boundary hooks)', () => {
    it('routes mode:user_prompt_submit entries through onUserPromptSubmit', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].timestamp).toBe(1700000000000);
      expect(frames[0].sessionId).toBe('s1');
    });

    it('routes mode:stop entries through onStop', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onStop: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'stop',
          tool: 'stop',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].timestamp).toBe(1700000000000);
      expect(frames[0].sessionId).toBe('s1');
    });

    it('includes slashCommand in onUserPromptSubmit frame when present', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
          sessionId: 's1',
          slashCommand: 'simplify',
        } as UserPromptSubmitHookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].slashCommand).toBe('simplify');
    });

    it('carries the collector platform stamp on the onUserPromptSubmit frame', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
          sessionId: 's1',
          slashCommand: 'polish',
          platform: 'copilot',
        } as UserPromptSubmitHookEvent,
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000001000,
          sessionId: 's1',
        } as UserPromptSubmitHookEvent,
      ]);

      expect(frames[0].platform).toBe('copilot');
      expect(frames[1]).not.toHaveProperty('platform');
    });

    it('carries the hook cwd on the onUserPromptSubmit frame', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
          sessionId: 's1',
          slashCommand: 'polish',
          cwd: '/work/app',
        } as UserPromptSubmitHookEvent,
      ]);

      expect(frames[0].cwd).toBe('/work/app');
    });

    it('delivers prompt frames and tool records in buffer order so a skill tracker stamps them correctly', () => {
      const tracker = new SkillActivationTracker();
      const stamped: Array<{ tool: string; skill: string | undefined }> = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: (record) => {
          stamped.push({ tool: record.toolName, skill: tracker.recordToolCall(record)?.name });
        },
        onUserPromptSubmit: (f) => tracker.recordPrompt(f.sessionId, f.slashCommand ?? null),
      });
      const prompt = (
        slashCommand?: string,
        timestamp = 1700000000000,
      ): UserPromptSubmitHookEvent =>
        ({
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp,
          sessionId: 's1',
          ...(slashCommand && { slashCommand }),
        }) as UserPromptSubmitHookEvent;

      processor.processEvents([
        prompt('simplify'),
        makePreEvent({ tool: 'Read', toolUseId: 'r1', sessionId: 's1' }),
        makePostEvent({ tool: 'Read', toolUseId: 'r1', sessionId: 's1' }),
        prompt(undefined, 1700000001000),
        makePreEvent({ tool: 'Bash', toolUseId: 'b1', sessionId: 's1' }),
        makePostEvent({ tool: 'Bash', toolUseId: 'b1', sessionId: 's1' }),
      ]);

      expect(stamped).toEqual([
        { tool: 'Read', skill: 'simplify' },
        { tool: 'Bash', skill: undefined },
      ]);
    });

    describe('idle gap between tool calls', () => {
      const t0 = 1700000000000;
      type Stamp = { tool: string; skill: string | undefined };

      function stampsFor(gapMs: number, opts: { promptFirst?: boolean; promptAfter?: boolean }) {
        const tracker = new SkillActivationTracker();
        const stamped: Stamp[] = [];
        const processor = new HookEventProcessor({
          store,
          onRecord: (record) => {
            stamped.push({ tool: record.toolName, skill: tracker.recordToolCall(record)?.name });
          },
          onPreToolUse: (e) => tracker.recordToolStart(e.sessionId, e.toolUseId!, e.timestamp),
          onUserPromptSubmit: (f) => tracker.recordPrompt(f.sessionId, f.slashCommand ?? null),
        });
        const prompt = (timestamp: number): UserPromptSubmitHookEvent =>
          ({
            mode: 'user_prompt_submit',
            tool: 'user_prompt_submit',
            timestamp,
            sessionId: 's1',
          }) as UserPromptSubmitHookEvent;
        const pair = (tool: string, id: string, at: number, extra?: Partial<PreHookEvent>) => [
          makePreEvent({ tool, toolUseId: id, sessionId: 's1', timestamp: at, ...extra }),
          makePostEvent({ tool, toolUseId: id, sessionId: 's1', timestamp: at + 50 }),
        ];
        processor.processEvents([
          ...(opts.promptFirst ? [prompt(t0 - 500)] : []),
          ...pair('Skill', 'k1', t0, { toolInput: { skill: 'review' } }),
          ...pair('Read', 'r1', t0 + 1000),
          ...(opts.promptAfter ? [prompt(t0 + 1000 + gapMs - 500)] : []),
          ...pair('Bash', 'b1', t0 + 1000 + gapMs),
        ]);
        return stamped;
      }

      describe('in a session that has sent no prompt', () => {
        it('closes the skill run once the session has been idle past the task idle timeout', () => {
          expect(stampsFor(DEFAULT_IDLE_TIMEOUT_MS + 1000, {})).toEqual([
            { tool: 'Skill', skill: 'review' },
            { tool: 'Read', skill: 'review' },
            { tool: 'Bash', skill: undefined },
          ]);
        });

        it('keeps the run open across a gap under the idle timeout', () => {
          expect(stampsFor(DEFAULT_IDLE_TIMEOUT_MS - 5000, {}).map((s) => s.skill)).toEqual([
            'review',
            'review',
            'review',
          ]);
        });
      });

      describe('in a session that has sent a prompt', () => {
        it.each([
          ['just past the idle timeout', DEFAULT_IDLE_TIMEOUT_MS + 1000],
          ['ten minutes', 10 * 60_000],
        ])('keeps the run open across a gap of %s', (_label, gapMs) => {
          expect(stampsFor(gapMs, { promptFirst: true }).map((s) => s.skill)).toEqual([
            'review',
            'review',
            'review',
          ]);
        });

        it('still closes the run on the next prompt', () => {
          expect(stampsFor(5000, { promptFirst: true, promptAfter: true })).toEqual([
            { tool: 'Skill', skill: 'review' },
            { tool: 'Read', skill: 'review' },
            { tool: 'Bash', skill: undefined },
          ]);
        });
      });
    });

    it('reports each pre as it is processed, so a call keeps the run open when it started', () => {
      const tracker = new SkillActivationTracker();
      const stamped: Array<string | undefined> = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: (record) => stamped.push(tracker.recordToolCall(record)?.name),
        onPreToolUse: (e) => tracker.recordToolStart(e.sessionId, e.toolUseId!, e.timestamp),
        onUserPromptSubmit: (f) => tracker.recordPrompt(f.sessionId, f.slashCommand ?? null),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1,
          sessionId: 's1',
          slashCommand: 'review',
        } as UserPromptSubmitHookEvent,
        makePreEvent({ tool: 'Bash', toolUseId: 'b1', sessionId: 's1' }),
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 2,
          sessionId: 's1',
          slashCommand: 'simplify',
        } as UserPromptSubmitHookEvent,
        makePostEvent({ tool: 'Bash', toolUseId: 'b1', sessionId: 's1' }),
      ]);

      expect(stamped).toEqual(['review']);
    });

    // Payload captured from GitHub Copilot CLI 1.0.124 under PascalCase hooks:
    // tool_name "skill", tool_input {"skill": "hello-probe"}.
    it.each(['copilot', 'copilot-sdk', 'copilot-app'])(
      'opens a skill run from a Copilot CLI skill call stamped %s',
      (platform) => {
        const tracker = new SkillActivationTracker();
        const opened: Array<{ tool: string; skillName: string | undefined; run?: string }> = [];
        const processor = new HookEventProcessor({
          store,
          onRecord: (record) =>
            opened.push({
              tool: record.toolName,
              skillName: record.skillName,
              run: tracker.recordToolCall(record)?.name,
            }),
        });

        processor.processEvents([
          makePreEvent({
            tool: 'skill',
            toolUseId: 'toolu_01S1YvYCVTrUhbK1amhsMTWb',
            sessionId: 's1',
            platform,
            toolInput: { skill: 'hello-probe' },
          }),
          makePostEvent({
            tool: 'skill',
            toolUseId: 'toolu_01S1YvYCVTrUhbK1amhsMTWb',
            sessionId: 's1',
            platform,
          }),
        ]);

        expect(opened).toEqual([{ tool: 'Skill', skillName: 'hello-probe', run: 'hello-probe' }]);
      },
    );

    it('omits slashCommand from onUserPromptSubmit frame when absent', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => frames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
          sessionId: 's1',
        } as HookEvent,
      ]);

      expect(frames).toHaveLength(1);
      expect(frames[0].slashCommand).toBeUndefined();
    });

    it('defaults sessionId to null when absent, for both user_prompt_submit and stop', () => {
      const promptFrames: import('./event-processor.js').BoundaryFrame[] = [];
      const stopFrames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: (f) => promptFrames.push(f),
        onStop: (f) => stopFrames.push(f),
      });

      processor.processEvents([
        {
          mode: 'user_prompt_submit',
          tool: 'user_prompt_submit',
          timestamp: 1700000000000,
        } as HookEvent,
        { mode: 'stop', tool: 'stop', timestamp: 1700000000001 } as HookEvent,
      ]);

      expect(promptFrames[0].sessionId).toBeNull();
      expect(stopFrames[0].sessionId).toBeNull();
    });

    it('falls back to Date.now() when timestamp is missing or not finite', () => {
      const frames: import('./event-processor.js').BoundaryFrame[] = [];
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onStop: (f) => frames.push(f),
      });

      const before = Date.now();
      processor.processEvents([
        { mode: 'stop', tool: 'stop', timestamp: NaN, sessionId: 's1' } as HookEvent,
      ]);
      const after = Date.now();

      expect(frames[0].timestamp).toBeGreaterThanOrEqual(before);
      expect(frames[0].timestamp).toBeLessThanOrEqual(after);
    });

    it('swallows errors from a throwing onUserPromptSubmit/onStop callback', () => {
      const processor = new HookEventProcessor({
        store,
        onRecord: () => undefined,
        onUserPromptSubmit: () => {
          throw new Error('boom');
        },
        onStop: () => {
          throw new Error('boom');
        },
      });

      expect(() =>
        processor.processEvents([
          {
            mode: 'user_prompt_submit',
            tool: 'user_prompt_submit',
            timestamp: 1700000000000,
            sessionId: 's1',
          } as HookEvent,
          { mode: 'stop', tool: 'stop', timestamp: 1700000000001, sessionId: 's1' } as HookEvent,
        ]),
      ).not.toThrow();
    });

    it('is a no-op when onUserPromptSubmit/onStop are not configured', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      expect(() =>
        processor.processEvents([
          {
            mode: 'user_prompt_submit',
            tool: 'user_prompt_submit',
            timestamp: 1700000000000,
          } as HookEvent,
          { mode: 'stop', tool: 'stop', timestamp: 1700000000001 } as HookEvent,
        ]),
      ).not.toThrow();
      expect(records).toHaveLength(0);
    });
  });

  describe('platform tool-name mapping', () => {
    it('maps a non-canonical tool name using the injected platform adapter', () => {
      const fakeAdapter = {
        platformName: 'fake',
        visibilityLevel: 'full-hooks' as const,
        supportTier: 'community' as const,
        capabilities: { instructionFilePaths: [] },
        initialize: async () => {},
        normalizeToolCall: () => {
          throw new Error('not used by this test');
        },
        mapToolName: (name: string) => (name === 'fs_read' ? 'Read' : 'Unknown'),
        getSessionMetadata: () => ({ platform: 'fake' }),
        getHookInstallInstructions: () => '',
        isSupported: () => true,
      };

      const processor = new HookEventProcessor({ store, onRecord, platformAdapter: fakeAdapter });
      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: 'toolu_map' }),
        makePostEvent({ tool: 'fs_read', toolUseId: 'toolu_map' }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Read');
    });

    it('defaults to the process-detected platform adapter when none is injected', () => {
      // No platformAdapter option passed — falls back to createDefaultRegistry().getActive(),
      // which resolves to GenericMcpAdapter (identity mapping) when no platform env vars are set.
      const processor = new HookEventProcessor({ store, onRecord });
      processor.processEvents([
        makePreEvent({ tool: 'Read', toolUseId: 'toolu_default' }),
        makePostEvent({ tool: 'Read', toolUseId: 'toolu_default' }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Read');
    });

    it('activePlatform getter reflects the injected platform adapter', () => {
      const fakeAdapter = {
        platformName: 'fake',
        visibilityLevel: 'full-hooks' as const,
        supportTier: 'community' as const,
        capabilities: { instructionFilePaths: [] },
        initialize: async () => {},
        normalizeToolCall: () => {
          throw new Error('not used by this test');
        },
        mapToolName: (name: string) => name,
        getSessionMetadata: () => ({ platform: 'fake' }),
        getHookInstallInstructions: () => '',
        isSupported: () => true,
      };

      const processor = new HookEventProcessor({ store, onRecord, platformAdapter: fakeAdapter });

      expect(processor.activePlatform).toBe('fake');
    });

    it('activePlatform getter falls back to the process-detected platform when none is injected', () => {
      // No platformAdapter option passed — falls back to createDefaultRegistry().getActive(),
      // which resolves to GenericMcpAdapter (platformName 'generic-mcp') when no platform
      // env vars are set, same default the tool-name-mapping test above relies on.
      const processor = new HookEventProcessor({ store, onRecord });

      expect(processor.activePlatform).toBe('generic-mcp');
    });

    it('a pre/post pair stamped platform: "kiro" flips activePlatform and maps Kiro tool names', () => {
      const processor = new HookEventProcessor({ store, onRecord });
      expect(processor.activePlatform).toBe('generic-mcp');

      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
        makePostEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
      ]);

      expect(processor.activePlatform).toBe('kiro');
      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Read');
    });

    it('a generic-mcp stamp never overrides the current platform', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
        makePostEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
      ]);
      expect(processor.activePlatform).toBe('kiro');

      processor.processEvents([
        makePreEvent({ tool: 'Read', toolUseId: 'toolu_generic', platform: 'generic-mcp' }),
        makePostEvent({ tool: 'Read', toolUseId: 'toolu_generic', platform: 'generic-mcp' }),
      ]);

      expect(processor.activePlatform).toBe('kiro');
    });

    it('an unrecognized platform stamp never overrides the current platform', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
        makePostEvent({ tool: 'fs_read', toolUseId: 'toolu_kiro', platform: 'kiro' }),
      ]);
      expect(processor.activePlatform).toBe('kiro');

      processor.processEvents([
        makePreEvent({ tool: 'Read', toolUseId: 'toolu_unknown', platform: 'some-unknown-tool' }),
        makePostEvent({ tool: 'Read', toolUseId: 'toolu_unknown', platform: 'some-unknown-tool' }),
      ]);

      expect(processor.activePlatform).toBe('kiro');
    });

    it('interleaved sessions each map tool names with their own stamped adapter', () => {
      const processor = new HookEventProcessor({ store, onRecord });

      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: 'a1', sessionId: 'sess-a', platform: 'kiro' }),
        makePostEvent({ tool: 'fs_read', toolUseId: 'a1', sessionId: 'sess-a', platform: 'kiro' }),
        makePreEvent({
          tool: 'view',
          toolUseId: 'b1',
          sessionId: 'sess-b',
          platform: 'copilot-sdk',
        }),
        makePostEvent({
          tool: 'view',
          toolUseId: 'b1',
          sessionId: 'sess-b',
          platform: 'copilot-sdk',
        }),
        // A later event for session A arrives WITHOUT a stamp while the last
        // process-level stamp is copilot-sdk — it must still map via the
        // adapter session A stamped earlier, not the other session's.
        makePreEvent({ tool: 'fs_write', toolUseId: 'a2', sessionId: 'sess-a' }),
        makePostEvent({ tool: 'fs_write', toolUseId: 'a2', sessionId: 'sess-a' }),
      ]);

      expect(records.map((r) => r.toolName)).toEqual(['Read', 'Read', 'Write']);
      // The session-summary label still follows the last non-generic stamp.
      expect(processor.activePlatform).toBe('copilot-sdk');
    });

    it('maps tool names correctly when pairing falls back to findOldestPendingKey (no toolUseId)', () => {
      const fakeAdapter = {
        platformName: 'fake',
        visibilityLevel: 'full-hooks' as const,
        supportTier: 'community' as const,
        capabilities: { instructionFilePaths: [] },
        initialize: async () => {},
        normalizeToolCall: () => {
          throw new Error('not used by this test');
        },
        mapToolName: (name: string) => (name === 'fs_read' ? 'Read' : 'Unknown'),
        getSessionMetadata: () => ({ platform: 'fake' }),
        getHookInstallInstructions: () => '',
        isSupported: () => true,
      };

      const processor = new HookEventProcessor({ store, onRecord, platformAdapter: fakeAdapter });
      // No toolUseId on either event — forces pairing through findOldestPendingKey(),
      // which compares mapped tool names case-insensitively.
      processor.processEvents([
        makePreEvent({ tool: 'fs_read', toolUseId: undefined, timestamp: 1000 }),
        makePostEvent({ tool: 'fs_read', toolUseId: undefined, timestamp: 1050 }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('Read');
      // Assert real pairing occurred via findOldestPendingKey, not an orphaned post:
      // a genuine pair reports the pre-event's timestamp and a non-null duration;
      // an orphaned post (durationMs: null) would report the post-event's own
      // timestamp (1050) instead, so this discriminates between the two outcomes.
      expect(records[0]!.durationMs).toBe(50);
      expect(records[0]!.timestamp).toBe(1000);
    });

    it('preserves the original tool name when the platform adapter cannot map it', () => {
      const fakeAdapter = {
        platformName: 'fake',
        visibilityLevel: 'full-hooks' as const,
        supportTier: 'community' as const,
        capabilities: { instructionFilePaths: [] },
        initialize: async () => {},
        normalizeToolCall: () => {
          throw new Error('not used by this test');
        },
        mapToolName: () => 'Unknown', // simulates an adapter with no entry for this tool
        getSessionMetadata: () => ({ platform: 'fake' }),
        getHookInstallInstructions: () => '',
        isSupported: () => true,
      };

      const processor = new HookEventProcessor({ store, onRecord, platformAdapter: fakeAdapter });
      processor.processEvents([
        makePreEvent({ tool: 'some_unmapped_mcp_tool', toolUseId: 'toolu_unmapped' }),
        makePostEvent({ tool: 'some_unmapped_mcp_tool', toolUseId: 'toolu_unmapped' }),
      ]);

      expect(records).toHaveLength(1);
      expect(records[0]!.toolName).toBe('some_unmapped_mcp_tool');
    });

    it('does not cross-pair two different unmapped tools that share no toolUseId', () => {
      const fakeAdapter = {
        platformName: 'fake',
        visibilityLevel: 'full-hooks' as const,
        supportTier: 'community' as const,
        capabilities: { instructionFilePaths: [] },
        initialize: async () => {},
        normalizeToolCall: () => {
          throw new Error('not used by this test');
        },
        mapToolName: () => 'Unknown', // every raw name maps to 'Unknown'
        getSessionMetadata: () => ({ platform: 'fake' }),
        getHookInstallInstructions: () => '',
        isSupported: () => true,
      };

      const processor = new HookEventProcessor({ store, onRecord, platformAdapter: fakeAdapter });
      // Two distinct unmapped tools, no toolUseId, fired concurrently at the same
      // timestamp. Before the fix, both pre-events collapsed to the same pairing
      // key ('Unknown:1000:...') by coincidence of mapping, and pairing relied on
      // raw-name distinctness to avoid cross-matching foo's post to bar's pre.
      processor.processEvents([
        makePreEvent({ tool: 'foo_tool', toolUseId: undefined, timestamp: 1000 }),
        makePreEvent({ tool: 'bar_tool', toolUseId: undefined, timestamp: 1000 }),
        makePostEvent({ tool: 'bar_tool', toolUseId: undefined, timestamp: 1050 }),
        makePostEvent({ tool: 'foo_tool', toolUseId: undefined, timestamp: 1060 }),
      ]);

      expect(records).toHaveLength(2);
      const fooRecord = records.find((r) => r.toolName === 'foo_tool');
      const barRecord = records.find((r) => r.toolName === 'bar_tool');
      expect(fooRecord).toBeDefined();
      expect(barRecord).toBeDefined();
      // Each post paired with its own tool's pre-event (both started at 1000),
      // not cross-matched to the other tool.
      expect(fooRecord!.durationMs).toBe(60);
      expect(barRecord!.durationMs).toBe(50);
    });
  });
});
