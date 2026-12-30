import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  toolCallToNrEvent,
  turnCostToNrEvents,
  skillRunToNrEvent,
  skillRunNoteToNrEvent,
  skillRunSummaryToNrEvent,
  workUnitToNrEvent,
  codingTaskToNrEvent,
  antiPatternToNrEvent,
  retryAlertToNrEvent,
  proxyToolCallToNrEvent,
  workflowRunToNrEvent,
  scriptWorkflowRunToNrEvent,
  subagentTurnToNrEvent,
  subagentTokenEventToNrEvent,
  observabilityHealthToNrEvent,
  proxyRequestToNrEvent,
  NrIngestManager,
  isProxyToolCall,
} from './nr-ingest.js';
import type {
  NrIngestOptions,
  WorkflowRunMetrics,
  ScriptWorkflowRunMetrics,
  SubagentTurnMetrics,
  ObservabilityHealthMetrics,
} from './nr-ingest.js';
import { parseToolSpecificFields } from '../hooks/tool-parsers.js';
import type { ToolCallRecord, SubagentTokenEvent } from '../storage/types.js';
import type { ProxyToolCallRecord, ProxyRequestRecord } from '../proxy/types.js';
import type { AiCodingTask } from '../metrics/task-detector.js';
import type { AntiPattern } from '../metrics/anti-patterns.js';
import { RetryDetector } from '../metrics/retry-detector.js';
import type { ThrashingAlert } from '../metrics/retry-detector.js';
import type { ClosedTurn, TurnCostAttribution } from '../metrics/turn-cost-attributor.js';
import type { ClosedSkillRun } from '../metrics/skill-run-ledger.js';
import type { ContextTurnSnapshot, ToolContextContribution } from '../metrics/context-tracker.js';
import { SessionTracker } from '../metrics/session-tracker.js';
import { CostTracker } from '../metrics/cost-tracker.js';
import { EfficiencyScorer } from '../metrics/efficiency-score.js';
import { GitEfficiencyTracker } from '../metrics/git-efficiency-tracker.js';
import { FeedbackCollector } from '../tools/workflow-tools.js';
import { ApiFailureTracker } from '../metrics/api-failure-tracker.js';
import { TurnCostAttributor } from '../metrics/turn-cost-attributor.js';
import type { TokenUsage } from '../core/index.js';
import type { ResolvedTier } from './tier-types.js';
import { VERSION } from '../version.js';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { HookEventProcessor } from '../hooks/event-processor.js';
import { appendToHookBuffer } from '../storage/hook-buffer.js';
import { LocalStore } from '../storage/local-store.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRecord(overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    id: 'rec-001',
    sessionId: 'sess-001',
    toolName: 'Read',
    toolUseId: 'toolu_001',
    timestamp: 1_700_000_000_000, // ms
    durationMs: 50,
    success: true,
    ...overrides,
  };
}

function makeUsage(overrides?: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: 10_000,
    outputTokens: 2_000,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 12_000,
    ...overrides,
  };
}

function makeProxyRecord(overrides?: Partial<ProxyToolCallRecord>): ProxyToolCallRecord {
  return {
    ...makeRecord(),
    serverName: 'test-server',
    upstreamLatencyMs: 10,
    ...overrides,
  };
}

function makeProxyRequestRecord(overrides?: Partial<ProxyRequestRecord>): ProxyRequestRecord {
  return {
    id: 'preq-001',
    serverName: 'nr-mcp-server',
    method: 'tools/list',
    timestamp: 1_700_000_000_000,
    durationMs: 15,
    upstreamLatencyMs: 10,
    success: true,
    ...overrides,
  };
}

function makeContextSnapshot(overrides?: Partial<ContextTurnSnapshot>): ContextTurnSnapshot {
  return {
    turnNumber: 3,
    timestamp: 1_700_000_000_000,
    inputTokens: 5000,
    outputTokens: 200,
    cacheReadTokens: 1000,
    cacheCreationTokens: 0,
    fillPercent: 0.25,
    breakdown: { system: 500, tools: 2000, user: 1500, assistant: 1000 },
    ...overrides,
  };
}

function makeToolContribution(
  overrides?: Partial<ToolContextContribution>,
): ToolContextContribution {
  return {
    tool: 'Read',
    totalBytes: 4000,
    estimatedTokens: 1000,
    percentOfToolOutput: 50,
    ...overrides,
  };
}

function makePattern(overrides?: Partial<AntiPattern>): AntiPattern {
  return {
    type: 'thrashing',
    tokensWasted: 0,
    suggestion: 'Consider reviewing your approach before retrying',
    ...overrides,
  };
}

function makeThrashingAlert(overrides?: Partial<ThrashingAlert>): ThrashingAlert {
  return {
    toolName: 'Bash',
    occurrences: 3,
    windowSize: 5,
    similarity: 1,
    tokensWastedEstimate: 42,
    timestamp: 1_700_000_000_000,
    sessionId: 'sess-001',
    ...overrides,
  };
}

function makeClosedTurn(overrides?: Partial<ClosedTurn>): ClosedTurn {
  const attribution: TurnCostAttribution = {
    turnId: 'turn-001',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_010_000,
    toolCalls: ['toolu_001'],
    toolNames: ['Read'],
    inputTokens: 10_000,
    outputTokens: 2_000,
    cacheReadTokens: 100,
    cacheCreationTokens: 50,
    model: 'claude-sonnet-4-20250514',
    estimatedCostUsd: 0.06,
    costPerToolCall: 0.06,
    sessionId: 'sess-001',
  };

  return {
    id: 'closed-turn-uuid-001',
    attribution,
    calls: [{ toolUseId: 'toolu_001', toolName: 'Read', skill: null }],
    skill: null,
    platform: 'claude-code',
    ...overrides,
  };
}

function makeTask(overrides?: Partial<AiCodingTask>): AiCodingTask {
  return {
    taskId: 'task-001',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_060_000,
    durationMs: 60_000,
    toolCallCount: 3,
    toolCallsByType: { Read: 2, Edit: 1 },
    filesRead: ['/a.ts', '/b.ts'],
    filesModified: ['/b.ts'],
    linesChanged: 10,
    linesAdded: 15,
    linesRemoved: 5,
    bashCommandsRun: 1,
    testsRun: 2,
    testsPassed: 2,
    buildRun: 1,
    buildPassed: 1,
    estimatedCostUsd: 0.004,
    tokensUsed: 1200,
    askedUserQuestions: 0,
    subAgentsSpawned: 0,
    toolCalls: [makeRecord({ sessionId: 'sess-001', platform: 'claude-code' })],
    ...overrides,
  };
}

function makeTier(overrides?: Partial<ResolvedTier>): ResolvedTier {
  return {
    name: 'personal',
    destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '12345' },
    eventTypes: ['*'],
    ...overrides,
  };
}

const mockSendEvents = jest
  .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
  .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });
const mockSendMetrics = jest
  .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
  .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });
const mockSendLogs = jest
  .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
  .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

function makeIngestOptions(overrides?: Partial<NrIngestOptions>): NrIngestOptions {
  return {
    licenseKey: 'test-license-key',
    transportOptions: {},
    developer: 'test-dev',
    appName: 'test-app',
    sessionTracker: new SessionTracker('test-session'),
    eventHarvestIntervalMs: 100_000, // long enough to not fire in tests
    metricHarvestIntervalMs: 100_000,
    sendEventsFn: mockSendEvents,
    sendMetricsFn: mockSendMetrics,
    sendLogsFn: mockSendLogs,
    ...overrides,
  };
}

let stderrSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockSendEvents.mockClear();
  mockSendMetrics.mockClear();
  mockSendLogs.mockClear();
});

afterEach(() => {
  stderrSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// toolCallToNrEvent()
// ---------------------------------------------------------------------------

describe('toolCallToNrEvent()', () => {
  it('serializes standard fields correctly', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev1',
      appName: 'my-app',
      sessionTraceId: 'sess-001',
    });

    expect(event.eventType).toBe('AiToolCall');
    expect(event.tool).toBe('Read');
    expect(event.tool_use_id).toBe('toolu_001');
    expect(event.success).toBe(true);
    expect(event.session_id).toBe('sess-001');
    expect(event.duration_ms).toBe(50);
    expect(event.developer).toBe('dev1');
    expect(event.app_name).toBe('my-app');
  });

  it('preserves timestamp in milliseconds', () => {
    const record = makeRecord({ timestamp: 1_700_000_000_000 });
    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.timestamp).toBe(1_700_000_000_000);
  });

  it('includes tool-specific fields from parsers', () => {
    const record = makeRecord({
      filePath: '/src/index.ts',
      lineOffset: 10,
      lineLimit: 50,
    } as Partial<ToolCallRecord>);

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.filePath).toBe('/src/index.ts');
    expect(event.lineOffset).toBe(10);
    expect(event.lineLimit).toBe(50);
  });

  it('includes bash-specific boolean fields', () => {
    const record = makeRecord({
      toolName: 'Bash',
      command: 'npm test',
      isTestCommand: true,
      isBuildCommand: false,
    } as Partial<ToolCallRecord>);

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.command).toBe('npm test');
    expect(event.isTestCommand).toBe(true);
    expect(event.isBuildCommand).toBe(false);
  });

  it('serializes bash classifier fields onto the AiToolCall event', () => {
    // The whole point of the classifier is that its output reaches NR. The
    // serializer relies on the index-signature spread loop, so this test
    // proves the contract end-to-end.
    const record = makeRecord({
      toolName: 'Bash',
      command: 'jest --watch',
      bashCategory: 'test-runner',
      bashLeading: 'jest',
      bashDestructive: false,
      bashNetwork: false,
    } as Partial<ToolCallRecord>);

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.bashCategory).toBe('test-runner');
    expect(event.bashLeading).toBe('jest');
    expect(event.bashDestructive).toBe(false);
    expect(event.bashNetwork).toBe(false);
  });

  it('includes turn_id and turn_number when present on the record', () => {
    // Locks in the mechanism the index.ts onRecord restructuring depends on:
    // turn_id/turn_number are attached to a plain ToolCallRecord object (not
    // mutated onto a readonly-typed one) and must still flow through here via
    // the generic index-signature spread loop.
    const record = makeRecord({
      turn_id: 'turn-abc-123',
      turn_number: 4,
    } as Partial<ToolCallRecord>);

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.turn_id).toBe('turn-abc-123');
    expect(event.turn_number).toBe(4);
  });

  it('includes platform attribute defaulting to claude-code', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.platform).toBe('claude-code');
  });

  it('uses explicit platform from record when present', () => {
    const record = makeRecord({ platform: 'cursor' } as Partial<ToolCallRecord>);
    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.platform).toBe('cursor');
  });

  it('maps agentId/agentType to snake_case agent_id/agent_type', () => {
    const record = makeRecord({ agentId: 'agent-abc123', agentType: 'general-purpose' });
    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.agent_id).toBe('agent-abc123');
    expect(event.agent_type).toBe('general-purpose');
    expect(event.agentId).toBeUndefined();
    expect(event.agentType).toBeUndefined();
  });

  it('omits agent_id/agent_type when the record carries none (parent-session call)', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.agent_id).toBeUndefined();
    expect(event.agent_type).toBeUndefined();
  });

  it('skips null and undefined values', () => {
    const record = makeRecord({
      durationMs: null,
      errorType: undefined,
      sessionId: null,
    });

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('duration_ms');
    expect(event).not.toHaveProperty('error_type');
    expect(event).not.toHaveProperty('session_id');
  });

  it('skips object/array values in tool-specific fields', () => {
    const record = makeRecord({
      toolInput: { file_path: '/a.ts' },
      toolOutput: ['line1', 'line2'],
    } as Partial<ToolCallRecord>);

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('toolInput');
    expect(event).not.toHaveProperty('toolOutput');
  });

  it('includes error fields when present', () => {
    const record = makeRecord({
      success: false,
      errorType: 'timeout',
      error: 'Command timed out after 30s',
    });

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.success).toBe(false);
    expect(event.error_type).toBe('timeout');
    expect(event.error).toBe('Command timed out after 30s');
  });

  it('includes inputSizeBytes, outputSizeBytes, inputHash when present', () => {
    const record = makeRecord({
      inputSizeBytes: 256,
      outputSizeBytes: 1024,
      inputHash: 'abc123',
    });

    const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

    expect(event.input_size_bytes).toBe(256);
    expect(event.output_size_bytes).toBe(1024);
    expect(event.input_hash).toBe('abc123');
  });

  describe('redaction', () => {
    // Long enough Bearer token to match the pattern's {20,200} length constraint.
    const SECRET_TOKEN = 'sk-test-deadbeef0123456789abcdef0123456789';

    it('redacts secrets in Bash command before emitting AiToolCall', () => {
      const record = makeRecord({
        toolName: 'Bash',
        command: `curl -H "Authorization: Bearer ${SECRET_TOKEN}" https://api.example.com`,
      } as Partial<ToolCallRecord>);

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(typeof event.command).toBe('string');
      expect(event.command as string).not.toContain(SECRET_TOKEN);
      expect(event.command as string).toContain('[REDACTED]');
    });

    it('redacts secrets in filePath / file_path / agentDescription / detail / pattern', () => {
      const record = makeRecord({
        filePath: `/tmp/config?token=${SECRET_TOKEN}`,
        file_path: `/tmp/other?token=${SECRET_TOKEN}`,
        pattern: 'AKIAIOSFODNN7EXAMPLE',
        agentDescription: `Use token ${SECRET_TOKEN} to fetch`,
        detail: `Read /etc/passwd with ${SECRET_TOKEN}`,
      } as unknown as Partial<ToolCallRecord>);

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.filePath as string).not.toContain(SECRET_TOKEN);
      expect(event.file_path as string).not.toContain(SECRET_TOKEN);
      expect(event.pattern as string).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(event.agentDescription as string).not.toContain(SECRET_TOKEN);
      expect(event.detail as string).not.toContain(SECRET_TOKEN);
    });

    it('redacts secrets in commandDescription / taskSubject / grepPath / globPath / agentTeamName', () => {
      const record = makeRecord({
        commandDescription: `Run curl with token ${SECRET_TOKEN}`,
        taskSubject: `Rotate token ${SECRET_TOKEN}`,
        grepPath: `/tmp/${SECRET_TOKEN}/src`,
        globPath: `/tmp/${SECRET_TOKEN}/**/*.ts`,
        agentTeamName: `team-${SECRET_TOKEN}`,
      } as unknown as Partial<ToolCallRecord>);

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.commandDescription as string).not.toContain(SECRET_TOKEN);
      expect(event.taskSubject as string).not.toContain(SECRET_TOKEN);
      expect(event.grepPath as string).not.toContain(SECRET_TOKEN);
      expect(event.globPath as string).not.toContain(SECRET_TOKEN);
      expect(event.agentTeamName as string).not.toContain(SECRET_TOKEN);
    });

    it('redacts secrets in skill_name', () => {
      const record = makeRecord({
        toolName: 'Skill',
        activeSkill: {
          name: `api-key-${SECRET_TOKEN}`,
          source: 'tool',
          runId: 'run-1',
        },
      });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.skill_name as string).not.toContain(SECRET_TOKEN);
      expect(event.skill_name as string).toContain('[REDACTED]');
    });

    it('emits the skill run as snake_case attributes and drops camelCase skillName', () => {
      const record = makeRecord({
        toolName: 'Skill',
        skillName: 'code-review',
        activeSkill: { name: 'code-review', source: 'slash', runId: 'run-7' },
      });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event).toMatchObject({
        skill_name: 'code-review',
        skill_source: 'slash',
        skill_run_id: 'run-7',
      });
      expect(event).not.toHaveProperty('skillName');
      expect(event).not.toHaveProperty('activeSkill');
      expect(event).not.toHaveProperty('skill_parent_run_id');
    });

    it('names the attempted skill on a failed Skill call outside any run', () => {
      const record = makeRecord({ toolName: 'Skill', skillName: 'deploy', success: false });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event).toMatchObject({ skill_name: 'deploy', skill_source: 'tool' });
      expect(event).not.toHaveProperty('skill_run_id');
    });

    it('keeps the surrounding run intact on a failed Skill call inside it', () => {
      const record = makeRecord({
        toolName: 'Skill',
        skillName: 'deploy',
        success: false,
        activeSkill: { name: 'review', source: 'slash', runId: 'run-1' },
      });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event).toMatchObject({
        skill_name: 'review',
        skill_source: 'slash',
        skill_run_id: 'run-1',
      });
    });

    it('emits skill_parent_run_id for a nested skill run', () => {
      const record = makeRecord({
        toolName: 'Read',
        activeSkill: { name: 'unslop', source: 'tool', runId: 'run-2', parentRunId: 'run-1' },
      });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.skill_parent_run_id).toBe('run-1');
    });

    it('redacts a secret in every string field the tool parsers can produce', () => {
      const withSecret = `before ${SECRET_TOKEN} after`;
      const input = {
        file_path: withSecret,
        command: withSecret,
        description: withSecret,
        pattern: withSecret,
        path: withSecret,
        output_mode: withSecret,
        prompt: withSecret,
        name: withSecret,
        team_name: withSecret,
        isolation: withSecret,
        model: withSecret,
        subject: withSecret,
        taskId: withSecret,
        status: withSecret,
        skill: withSecret,
        args: withSecret,
        content: withSecret,
        old_string: withSecret,
        new_string: withSecret,
      };
      const output = { editError: withSecret, spawnedAgentId: withSecret, exitCode: withSecret };
      const toolNames = [
        'Read',
        'Write',
        'Edit',
        'Bash',
        'Grep',
        'Glob',
        'Agent',
        'AskUserQuestion',
        'TaskCreate',
        'TaskUpdate',
        'Skill',
      ];

      const leaked: string[] = [];
      for (const toolName of toolNames) {
        const fields = parseToolSpecificFields(toolName, input, output);
        const record = makeRecord({ toolName, ...fields } as unknown as Partial<ToolCallRecord>);
        const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });
        for (const [key, value] of Object.entries(event)) {
          if (typeof value === 'string' && value.includes(SECRET_TOKEN)) {
            leaked.push(`${toolName}.${key}`);
          }
        }
      }

      expect(leaked).toEqual([]);
    });

    it('redacts a secret in the tool name, agent type, agent id and error type', () => {
      const withSecret = `before ${SECRET_TOKEN} after`;
      const record = makeRecord({
        toolName: withSecret,
        agentType: withSecret,
        agentId: withSecret,
        errorType: withSecret,
      } as unknown as Partial<ToolCallRecord>);

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      for (const key of ['tool', 'agent_type', 'agent_id', 'error_type']) {
        expect(event[key] as string).not.toContain(SECRET_TOKEN);
      }
    });

    it('leaves a tool name and an agent type unchanged, even when they contain sk-', () => {
      const names = [
        ['mcp__task-master-ai__get_next_task', 'task-orchestrator-release-notes'],
        ['mcp__risk-engine__score_transaction_batch', 'general-purpose'],
        ['mcp__plugin_nr_nr-mcp-server__execute_nrql_query', 'general-purpose'],
      ] as const;

      for (const [toolName, agentType] of names) {
        const record = makeRecord({ toolName, agentType } as unknown as Partial<ToolCallRecord>);
        const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

        expect(event.tool).toBe(toolName);
        expect(event.agent_type).toBe(agentType);
      }
    });

    it('does not redact non-sensitive string fields', () => {
      const record = makeRecord({
        toolName: 'Bash',
        isTestCommand: true,
        someBenignString: 'hello world',
      } as unknown as Partial<ToolCallRecord>);

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.someBenignString).toBe('hello world');
      expect(event.isTestCommand).toBe(true);
    });

    it('redacts secrets in record.error', () => {
      const record = makeRecord({
        success: false,
        errorType: 'http_error',
        error: `curl: (22) The requested URL returned error 401 — Authorization: Bearer ${SECRET_TOKEN}`,
      });

      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.error as string).not.toContain(SECRET_TOKEN);
      expect(event.error as string).toContain('[REDACTED]');
    });

    it('does not send transcriptPath, which embeds the home directory', () => {
      const record = makeRecord({
        transcriptPath: '/Users/alice/.claude/projects/x/session.jsonl',
      } as Partial<ToolCallRecord>);
      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event).not.toHaveProperty('transcriptPath');
      expect(JSON.stringify(event)).not.toContain('alice');
    });

    it('includes event_version: 1 on AiToolCall', () => {
      const record = makeRecord();
      const event = toolCallToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.event_version).toBe(1);
    });
  });

  // AiToolCall carries no cost/token fields of its own (cost lives on
  // AiCodingTask/AiSubagentTurn instead), so companionMode has nothing to
  // tag here — toolCallToNrEvent's attrs type has no companionMode option.
  it('never carries cost_authority — AiToolCall has no cost fields to tag', () => {
    const event = toolCallToNrEvent(
      makeRecord({ platform: 'claude-code' } as Partial<ToolCallRecord>),
      {
        developer: 'd',
        appName: 'a',
      },
    );
    expect(event).not.toHaveProperty('cost_authority');
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager
// ---------------------------------------------------------------------------

describe('NrIngestManager', () => {
  describe('otlp pipeline construction', () => {
    const otlpOf = (m: NrIngestManager) =>
      m as unknown as { otlpTransport: unknown; otlpEventBridge: unknown };

    it('builds no OTLP pipeline from an endpoint alone when transport is nr-events-api', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({ otlpEndpoint: 'http://127.0.0.1:4318', transport: 'nr-events-api' }),
      );
      expect(otlpOf(manager).otlpTransport).toBeNull();
      expect(otlpOf(manager).otlpEventBridge).toBeNull();
      await manager.stop();
    });

    it('builds the OTLP pipeline when transport is both', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({ otlpEndpoint: 'http://127.0.0.1:4318', transport: 'both' }),
      );
      expect(otlpOf(manager).otlpTransport).not.toBeNull();
      expect(otlpOf(manager).otlpEventBridge).not.toBeNull();
      await manager.stop();
    });

    it('falls back to no OTLP pipeline when the endpoint is rejected', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({ otlpEndpoint: 'http://otel-collector:4318', transport: 'both' }),
      );
      expect(otlpOf(manager).otlpTransport).toBeNull();
      expect(otlpOf(manager).otlpEventBridge).toBeNull();
      await manager.stop();
    });
  });

  describe('ingestToolCall()', () => {
    it('buffers event and records metrics (verified via flush)', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(makeRecord({ toolName: 'Edit', durationMs: 120 }));

      manager.start();
      await manager.stop();

      // Event was flushed (AiToolCall + AiAuditEvent per tool call)
      expect(mockSendEvents).toHaveBeenCalled();
      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      expect(sentEvents).toHaveLength(2);
      const toolCallEvent = sentEvents.find((e) => e.eventType === 'AiToolCall')!;
      expect(toolCallEvent.tool).toBe('Edit');
      expect(toolCallEvent.duration_ms).toBe(120);

      // Metrics were flushed
      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);
      expect(metricNames).toContain('ai.tool.call_count');
      expect(metricNames).toContain('ai.tool.duration_ms');
      expect(metricNames).toContain('ai.tool.success');
    });

    it("tags proxy tool call metrics with the record's own sessionId, not sessionTraceId", async () => {
      const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId: 'proxy-trace-id' }));

      manager.ingestToolCall(makeProxyRecord({ sessionId: 'proxy-conn-xyz' }));

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const callCountMetric = sentMetrics.find((m) => m.name === 'ai.tool.call_count')!;
      const attrs = callCountMetric.attributes as Record<string, unknown>;
      expect(attrs.session_id).toBe('proxy-conn-xyz');
    });

    it("tags non-proxy tool call metrics with the record's own sessionId when present", async () => {
      const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId: 'proxy-trace-id' }));

      manager.ingestToolCall(makeRecord({ sessionId: 'hook-session-001' }));

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const callCountMetric = sentMetrics.find((m) => m.name === 'ai.tool.call_count')!;
      const attrs = callCountMetric.attributes as Record<string, unknown>;
      expect(attrs.session_id).toBe('hook-session-001');
    });

    it('tags tool call metrics with repo_url when configured (regression: teamDims previously omitted it)', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({ repoUrl: 'https://github.com/org/repo' }),
      );

      manager.ingestToolCall(makeRecord());

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const callCountMetric = sentMetrics.find((m) => m.name === 'ai.tool.call_count')!;
      const attrs = callCountMetric.attributes as Record<string, unknown>;
      expect(attrs.repo_url).toBe('https://github.com/org/repo');
    });
  });

  describe('proxyRequestToNrEvent()', () => {
    it('serializes AiProxyRequest fields correctly', () => {
      const record = makeProxyRequestRecord();
      const event = proxyRequestToNrEvent(record, { developer: 'dev1', appName: 'my-app' });

      expect(event.eventType).toBe('AiProxyRequest');
      expect(event.server).toBe('nr-mcp-server');
      expect(event.method).toBe('tools/list');
      expect(event.duration_ms).toBe(15);
      expect(event.upstream_latency_ms).toBe(10);
      expect(event.success).toBe(true);
      expect(event.developer).toBe('dev1');
      expect(event.app_name).toBe('my-app');
    });

    it('includes proxy_overhead_ms and response_size_bytes when present', () => {
      const record = makeProxyRequestRecord({ proxyOverheadMs: 3, responseSizeBytes: 512 });
      const event = proxyRequestToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.proxy_overhead_ms).toBe(3);
      expect(event.response_size_bytes).toBe(512);
    });

    it('omits proxy_overhead_ms and response_size_bytes when absent', () => {
      const record = makeProxyRequestRecord();
      const event = proxyRequestToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event).not.toHaveProperty('proxy_overhead_ms');
      expect(event).not.toHaveProperty('response_size_bytes');
    });

    it('includes team_id/project_id/org_id when provided', () => {
      const record = makeProxyRequestRecord();
      const event = proxyRequestToNrEvent(record, {
        developer: 'd',
        appName: 'a',
        teamId: 'team-1',
        projectId: 'proj-1',
        orgId: 'org-1',
      });

      expect(event.team_id).toBe('team-1');
      expect(event.project_id).toBe('proj-1');
      expect(event.org_id).toBe('org-1');
    });

    it('includes event_version: 1 on AiProxyRequest', () => {
      const record = makeProxyRequestRecord();
      const event = proxyRequestToNrEvent(record, { developer: 'd', appName: 'a' });

      expect(event.event_version).toBe(1);
    });
  });

  describe('ingestCodingTask()', () => {
    it('classifies the task outcome and stamps the active model (verified via flush)', async () => {
      const costTracker = {
        getMetrics: () => ({ model: 'claude-opus-5' }),
        emitMetrics: () => undefined,
      } as unknown as CostTracker;
      const manager = new NrIngestManager(makeIngestOptions({ costTracker }));

      // makeTask() modifies a .ts file with no test failures → 'refactor'.
      manager.ingestCodingTask(makeTask());

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const taskEvent = sentEvents.find((e) => e.eventType === 'AiCodingTask')!;
      expect(taskEvent).toBeDefined();
      expect(taskEvent.outcome_type).toBe('refactor');
      expect(taskEvent.model).toBe('claude-opus-5');
    });

    it('omits model when no cost tracker is wired', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestCodingTask(makeTask());

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const taskEvent = sentEvents.find((e) => e.eventType === 'AiCodingTask')!;
      expect(taskEvent).toBeDefined();
      expect(taskEvent.outcome_type).toBe('refactor');
      expect(taskEvent).not.toHaveProperty('model');
    });
  });

  describe('ingestProxyRequest()', () => {
    it('buffers AiProxyRequest event and records proxy metrics (verified via flush)', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestProxyRequest(makeProxyRequestRecord({ method: 'tools/call', durationMs: 42 }));

      manager.start();
      await manager.stop();

      expect(mockSendEvents).toHaveBeenCalled();
      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const proxyEvent = sentEvents.find((e) => e.eventType === 'AiProxyRequest')!;
      expect(proxyEvent).toBeDefined();
      expect(proxyEvent.method).toBe('tools/call');
      expect(proxyEvent.duration_ms).toBe(42);

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);
      expect(metricNames).toContain('ai.mcp.proxy_request_count');
      expect(metricNames).toContain('ai.mcp.proxy_request_duration_ms');
    });

    it('does not emit ai.mcp.proxy_request_duration_ms metric when durationMs is null', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestProxyRequest(makeProxyRequestRecord({ durationMs: null as unknown as number }));

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);
      expect(metricNames).not.toContain('ai.mcp.proxy_request_duration_ms');
    });
  });

  describe('ingestContextSnapshot()', () => {
    it('buffers AiContextSnapshot event with breakdown fields (verified via flush)', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestContextSnapshot(makeContextSnapshot(), [makeToolContribution()]);

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const snapshotEvent = sentEvents.find((e) => e.eventType === 'AiContextSnapshot')!;
      expect(snapshotEvent).toBeDefined();
      expect(snapshotEvent.turn_number).toBe(3);
      expect(snapshotEvent.total_context_tokens).toBe(5000);
      expect(snapshotEvent.fill_percent).toBe(0.25);
      expect(snapshotEvent.system_tokens).toBe(500);
      expect(snapshotEvent.tool_tokens).toBe(2000);
      expect(snapshotEvent.user_tokens).toBe(1500);
      expect(snapshotEvent.assistant_tokens).toBe(1000);
      expect(snapshotEvent.top_tool).toBe('Read');
      expect(snapshotEvent.top_tool_bytes).toBe(4000);
      expect(snapshotEvent.top_tool_tokens).toBe(1000);
    });

    it('omits top_tool fields when topTools is empty', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestContextSnapshot(makeContextSnapshot(), []);

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const snapshotEvent = sentEvents.find((e) => e.eventType === 'AiContextSnapshot')!;
      expect(snapshotEvent).not.toHaveProperty('top_tool');
      expect(snapshotEvent).not.toHaveProperty('top_tool_bytes');
      expect(snapshotEvent).not.toHaveProperty('top_tool_tokens');
    });

    it('includes session_id from sessionTraceId when set', async () => {
      const manager = new NrIngestManager({
        ...makeIngestOptions(),
        sessionTraceId: 'trace-abc',
      });

      manager.ingestContextSnapshot(makeContextSnapshot(), []);

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const snapshotEvent = sentEvents.find((e) => e.eventType === 'AiContextSnapshot')!;
      expect(snapshotEvent.session_id).toBe('trace-abc');
    });

    it('stamps the token event session id over the ingesting process id', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestContextSnapshot(makeContextSnapshot(), [], 'other-session');

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const snapshotEvent = sentEvents.find((e) => e.eventType === 'AiContextSnapshot')!;
      expect(snapshotEvent.session_id).toBe('other-session');
    });

    it('includes event_version: 1 on AiContextSnapshot', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestContextSnapshot(makeContextSnapshot(), []);

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const snapshotEvent = sentEvents.find((e) => e.eventType === 'AiContextSnapshot')!;
      expect(snapshotEvent.event_version).toBe(1);
    });
  });

  describe('ingestToolCall() security alerts', () => {
    it('reports a triggered alert as AiAuditEvent attributes without a separate event', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(makeRecord({ toolName: 'Bash', command: 'rm -rf /' }));

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      expect(sentEvents.map((e) => e.eventType).sort()).toEqual(['AiAuditEvent', 'AiToolCall']);
      const auditEvent = sentEvents.find((e) => e.eventType === 'AiAuditEvent')!;
      expect(auditEvent).toMatchObject({
        'audit.security_alert': true,
        'audit.severity': 'critical',
        'audit.alert_type': 'destructive_command',
      });
    });

    it('marks a benign tool call as not alerting, with no separate event', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(makeRecord({ toolName: 'Read', filePath: '/src/index.ts' }));

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      // AiToolCall + AiAuditEvent only
      expect(sentEvents).toHaveLength(2);
      const auditEvent = sentEvents.find((e) => e.eventType === 'AiAuditEvent')!;
      expect(auditEvent['audit.security_alert']).toBe(false);
    });
  });

  describe('ingestAuditRecord()', () => {
    it('sends a non-tool-call audit record as an AiAuditEvent', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestAuditRecord({
        id: 'audit-1',
        timestamp: 1_700_000_000_000,
        sessionId: 'sess-1',
        action: 'HookInstall',
        tool: 'nr_observe_install_hooks',
        detail: 'HookInstall: /home/dev/.claude/settings.json',
        developer: 'dev',
      });

      manager.start();
      await manager.stop();

      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      expect(sentEvents).toHaveLength(1);
      expect(sentEvents[0]).toMatchObject({
        eventType: 'AiAuditEvent',
        tool: 'nr_observe_install_hooks',
      });
    });

    function makeInstallRecord(sessionId: string | null) {
      return {
        id: 'audit-2',
        timestamp: 1_700_000_000_000,
        sessionId,
        action: 'HookInstall' as const,
        tool: 'nr_observe_install_hooks',
        detail: 'HookInstall: /home/dev/.claude/settings.json',
        developer: 'dev',
      };
    }

    async function sendOne(sessionTraceId: string, sessionId: string | null) {
      const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId }));
      manager.ingestAuditRecord(makeInstallRecord(sessionId));
      manager.start();
      await manager.stop();
      const events = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const logs = (mockSendLogs.mock.calls[0] as unknown[])[0] as Array<Record<string, unknown>>;
      return { event: events[0], logs };
    }

    it('falls back to sessionTraceId when the record has no sessionId', async () => {
      const { event } = await sendOne('trace-abc', null);
      expect(event.session_id).toBe('trace-abc');
    });

    it("keeps the record's own sessionId over sessionTraceId", async () => {
      const { event } = await sendOne('trace-abc', 'sess-own');
      expect(event.session_id).toBe('sess-own');
    });

    it('does not fall back to a synthetic pending sessionTraceId', async () => {
      const { event } = await sendOne('pending-1700000000000', null);
      expect('session_id' in event).toBe(false);
    });

    it('queues the record for the NR Logs API', async () => {
      const { logs } = await sendOne('trace-abc', null);
      expect(logs.map((l) => l.message)).toEqual(['HookInstall: /home/dev/.claude/settings.json']);
    });
  });

  describe('start() / stop() lifecycle', () => {
    it('starts and stops without errors', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.start();
      await manager.stop();
    });

    it('calling start() twice does not create a second session-gauge interval', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.start();
      const intervalIdAfterFirst = (manager as unknown as { sessionGaugeIntervalId: unknown })
        .sessionGaugeIntervalId;

      manager.start(); // second call — should be a no-op
      const intervalIdAfterSecond = (manager as unknown as { sessionGaugeIntervalId: unknown })
        .sessionGaugeIntervalId;

      expect(intervalIdAfterSecond).toBe(intervalIdAfterFirst);

      await manager.stop();
    });

    it('stop() triggers final flush of events and metrics', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(makeRecord({ toolName: 'Read', durationMs: 50 }));
      manager.ingestToolCall(makeRecord({ toolName: 'Bash', durationMs: 200 }));

      manager.start();
      await manager.stop();

      expect(mockSendEvents).toHaveBeenCalled();
      const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      // 2 AiToolCall + 2 AiAuditEvent = 4 events
      expect(sentEvents).toHaveLength(4);
      const toolCallEvents = sentEvents.filter((e) => e.eventType === 'AiToolCall');
      expect(toolCallEvents).toHaveLength(2);
      expect(toolCallEvents[0]!.tool).toBe('Read');
      expect(toolCallEvents[1]!.tool).toBe('Bash');

      expect(mockSendMetrics).toHaveBeenCalled();
    });

    it('emits session gauges on stop', async () => {
      const sessionTracker = new SessionTracker('gauge-session');
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/a.ts' }));
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Write', filePath: '/b.ts' }));

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker }));

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);

      expect(metricNames).toContain('ai.session.duration_ms');
      expect(metricNames).toContain('ai.session.unique_files_read');
      expect(metricNames).toContain('ai.session.unique_files_written');
    });

    it('skips ai.session.* gauges when trackSessionGauges is false (proxy mode)', async () => {
      const sessionTracker = new SessionTracker('proxy-gauge-session');
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/a.ts' }));

      const manager = new NrIngestManager(
        makeIngestOptions({ sessionTracker, trackSessionGauges: false }),
      );

      manager.start();
      await manager.stop();

      // Nothing else emits metrics in this scenario, so sendMetrics may not
      // be called at all — the point is that ai.session.* gauges specifically
      // never appear, not that some other metric was flushed.
      const sentMetrics = ((mockSendMetrics.mock.calls[0] as unknown[])?.[0] ?? []) as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);

      expect(metricNames).not.toContain('ai.session.duration_ms');
      expect(metricNames).not.toContain('ai.session.unique_files_read');
      expect(metricNames).not.toContain('ai.session.unique_files_written');
    });

    it('emits ai.cost.* gauges on stop when companionMode is false (default)', async () => {
      const sessionTracker = new SessionTracker('cost-gauge-session');
      const costTracker = new CostTracker(sessionTracker);
      costTracker.recordTokenUsage(makeUsage(), 'claude-sonnet-4');

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker, costTracker }));

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);

      expect(metricNames).toContain('ai.cost.session_total_usd');
      expect(metricNames).toContain('ai.cost.tokens_input');
    });

    it('derives a provider attr from the model attr on ai.cost.* gauges', async () => {
      const sessionTracker = new SessionTracker('cost-provider-session');
      const costTracker = new CostTracker(sessionTracker);
      costTracker.recordTokenUsage(makeUsage(), 'claude-sonnet-5');

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker, costTracker }));

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<{
        name: string;
        attributes?: Record<string, unknown>;
      }>;
      const costMetric = sentMetrics.find((m) => m.name === 'ai.cost.session_total_usd');

      expect(costMetric?.attributes?.model).toBe('claude-sonnet-5');
      expect(costMetric?.attributes?.provider).toBe('anthropic');
    });

    it('derives a provider attr from the model attr on ai.efficiency.* gauges too', async () => {
      const sessionTracker = new SessionTracker('efficiency-provider-session');
      const costTracker = new CostTracker(sessionTracker);
      costTracker.recordTokenUsage(makeUsage(), 'claude-sonnet-5');
      const efficiencyScorer = new EfficiencyScorer({ costTracker });
      efficiencyScorer.computeScore(makeTask());

      const manager = new NrIngestManager(
        makeIngestOptions({ sessionTracker, costTracker, efficiencyScorer }),
      );

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<{
        name: string;
        attributes?: Record<string, unknown>;
      }>;
      const scoreMetric = sentMetrics.find((m) => m.name === 'ai.efficiency.score');

      expect(scoreMetric?.attributes?.model).toBe('claude-sonnet-5');
      expect(scoreMetric?.attributes?.provider).toBe('anthropic');
    });

    it('suppresses ai.cost.* gauges when companionMode is true', async () => {
      const sessionTracker = new SessionTracker('companion-gauge-session');
      const costTracker = new CostTracker(sessionTracker);
      costTracker.recordTokenUsage(makeUsage(), 'claude-sonnet-4');

      const manager = new NrIngestManager(
        makeIngestOptions({ sessionTracker, costTracker, companionMode: true }),
      );

      manager.start();
      await manager.stop();

      const sentMetrics = ((mockSendMetrics.mock.calls[0] as unknown[])?.[0] ?? []) as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);

      expect(metricNames).not.toContain('ai.cost.session_total_usd');
      expect(metricNames).not.toContain('ai.cost.tokens_input');
      expect(metricNames).not.toContain('ai.cost.cost_per_line_of_code');
    });

    it('companionMode does not suppress efficiencyScorer/feedbackCollector gauges', async () => {
      const sessionTracker = new SessionTracker('companion-feedback-session');
      const feedbackCollector = new FeedbackCollector();
      feedbackCollector.record({ quality: 'good' });

      const manager = new NrIngestManager(
        makeIngestOptions({ sessionTracker, feedbackCollector, companionMode: true }),
      );

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const feedbackMetrics = sentMetrics.filter((m) => m.name === 'ai.feedback.count');
      expect(feedbackMetrics).toHaveLength(1);
    });

    it('emits ai.feedback.count on stop when a feedbackCollector is provided', async () => {
      const sessionTracker = new SessionTracker('feedback-session');
      const feedbackCollector = new FeedbackCollector();
      feedbackCollector.record({ quality: 'good' });

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker, feedbackCollector }));

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const feedbackMetrics = sentMetrics.filter((m) => m.name === 'ai.feedback.count');
      expect(feedbackMetrics).toHaveLength(1);
    });

    it('emits ai.api.failures_total on stop when an apiFailureTracker is provided', async () => {
      const sessionTracker = new SessionTracker('api-failure-session');
      const apiFailureTracker = new ApiFailureTracker();
      apiFailureTracker.recordFailure({
        errorType: 'rate_limit',
        model: 'claude-sonnet-5',
        turnNumber: 1,
        tokensInFlight: 0,
        recoverySucceeded: false,
      });

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker, apiFailureTracker }));

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const failureMetrics = sentMetrics.filter((m) => m.name === 'ai.api.failures_total');
      expect(failureMetrics).toHaveLength(1);
    });

    describe('ai.retry.* thrashing metrics', () => {
      const thrash = (detector: RetryDetector, n: number): void => {
        for (let i = 0; i < n; i++) {
          detector.recordToolCall(
            makeRecord({ id: `r${i}`, toolName: 'Bash', success: false, command: 'npm test' }),
          );
        }
      };
      const harvested = (callIndex: number, name: string): Array<Record<string, unknown>> => {
        const sent = (mockSendMetrics.mock.calls[callIndex] as unknown[])[0] as Array<
          Record<string, unknown>
        >;
        return sent.filter((m) => m.name === name);
      };

      it('sends both metrics after a thrashing alert, and the second harvest reports the same total instead of adding it again', async () => {
        jest.useFakeTimers();
        try {
          const retryDetector = new RetryDetector();
          thrash(retryDetector, 3);
          const { totalAlertsEmitted, totalTokensWasted } = retryDetector.getMetrics();
          expect(totalAlertsEmitted).toBe(1);

          const manager = new NrIngestManager(
            makeIngestOptions({ retryDetector, metricHarvestIntervalMs: 1_000 }),
          );
          manager.start();
          await jest.advanceTimersByTimeAsync(1_000);
          await jest.advanceTimersByTimeAsync(1_000);
          await manager.stop();

          const callsWithAlerts = mockSendMetrics.mock.calls.filter(
            (_c, i) => harvested(i, 'ai.retry.alerts_total').length > 0,
          );
          expect(callsWithAlerts.length).toBeGreaterThanOrEqual(2);
          for (let i = 0; i < mockSendMetrics.mock.calls.length; i++) {
            const alerts = harvested(i, 'ai.retry.alerts_total');
            const wasted = harvested(i, 'ai.retry.tokens_wasted');
            if (alerts.length === 0) continue;
            expect(alerts).toHaveLength(1);
            expect(alerts[0].value).toMatchObject({
              min: totalAlertsEmitted,
              max: totalAlertsEmitted,
            });
            expect(wasted).toHaveLength(1);
            expect(wasted[0].value).toMatchObject({
              min: totalTokensWasted,
              max: totalTokensWasted,
            });
          }
        } finally {
          jest.useRealTimers();
        }
      });

      it('sends nothing before an alert has fired', async () => {
        const manager = new NrIngestManager(
          makeIngestOptions({ retryDetector: new RetryDetector() }),
        );
        manager.start();
        await manager.stop();

        expect(harvested(0, 'ai.retry.alerts_total')).toHaveLength(0);
      });

      it('still sends in companionMode, since tool-call thrashing is not a cost gauge', async () => {
        const retryDetector = new RetryDetector();
        thrash(retryDetector, 3);
        const manager = new NrIngestManager(
          makeIngestOptions({ retryDetector, companionMode: true }),
        );
        manager.start();
        await manager.stop();

        expect(harvested(0, 'ai.retry.alerts_total')).toHaveLength(1);
      });
    });

    it('emits the five ai.git.* metrics on stop when a gitEfficiencyTracker is provided, tagged with developer/session attrs', async () => {
      const sessionTracker = new SessionTracker('git-metrics-session');
      const gitEfficiencyTracker = new GitEfficiencyTracker();
      const own = (command: string) => makeRecord({ sessionId: 'sess-git-1', command });
      gitEfficiencyTracker.recordToolCall(own('git commit -m "x"'));
      gitEfficiencyTracker.recordToolCall(own('git push origin feature'));
      gitEfficiencyTracker.recordToolCall(own('git push --force origin feature'));
      gitEfficiencyTracker.recordToolCall(own('gh pr create --title "x"'));
      gitEfficiencyTracker.recordToolCall(own('gh pr merge 1'));

      const manager = new NrIngestManager(
        makeIngestOptions({
          sessionTracker,
          gitEfficiencyTracker,
          sessionTraceId: 'sess-git-1',
        }),
      );

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<{
        name: string;
        attributes?: Record<string, unknown>;
        value: { sum: number };
      }>;

      const expectedNamesAndSums: Array<[string, number]> = [
        ['ai.git.commit_count', 1],
        ['ai.git.push_count', 2],
        ['ai.git.force_push_count', 1],
        ['ai.git.pr_created', 1],
        ['ai.git.pr_merged', 1],
      ];
      for (const [name, sum] of expectedNamesAndSums) {
        const metric = sentMetrics.find((m) => m.name === name);
        expect(metric).toBeDefined();
        expect(metric!.value.sum).toBe(sum);
        expect(metric!.attributes?.developer).toBe('test-dev');
        expect(metric!.attributes?.session_id).toBe('sess-git-1');
      }
    });

    describe('ai.git.* per session', () => {
      const gitGauges = async (
        tracker: GitEfficiencyTracker,
        sessionTraceId: string,
      ): Promise<Record<string, number>> => {
        mockSendMetrics.mockClear();
        const manager = new NrIngestManager(
          makeIngestOptions({ gitEfficiencyTracker: tracker, sessionTraceId }),
        );
        manager.start();
        await manager.stop();
        const sent = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<{
          name: string;
          attributes?: Record<string, unknown>;
          value: { sum: number };
        }>;
        const gauges: Record<string, number> = {};
        for (const m of sent) {
          if (!m.name.startsWith('ai.git.')) continue;
          expect(m.attributes?.session_id).toBe(sessionTraceId);
          gauges[m.name] = m.value.sum;
        }
        return gauges;
      };

      const earlierSessionMadeAPr = (tracker: GitEfficiencyTracker): void => {
        const earlier = (command: string, timestamp: number) =>
          makeRecord({ sessionId: 'sess-a', command, timestamp });
        tracker.recordToolCall(earlier('git commit -m "a"', 1_000));
        tracker.recordToolCall(earlier('git push origin a', 2_000));
        tracker.recordToolCall(earlier('git push --force origin a', 3_000));
        tracker.recordToolCall(earlier('gh pr create --fill', 4_000));
        tracker.recordToolCall(earlier('gh pr merge 3', 5_000));
      };

      it("sends only the reporting session's own events, not the day's other sessions", async () => {
        const tracker = new GitEfficiencyTracker();
        earlierSessionMadeAPr(tracker);
        tracker.replayTimeline([
          {
            timestamp: 6_000,
            toolName: 'Bash',
            durationMs: 10,
            success: true,
            command: 'gh pr create --fill',
          },
        ]);
        tracker.hydrateGitLog([{ timestamp: 7_000, hash: 'abc1234' }]);
        tracker.recordToolCall(
          makeRecord({ sessionId: 'sess-b', command: 'git commit -m "b"', timestamp: 60_000 }),
        );

        expect(await gitGauges(tracker, 'sess-b')).toEqual({
          'ai.git.commit_count': 1,
          'ai.git.push_count': 0,
          'ai.git.force_push_count': 0,
          'ai.git.pr_created': 0,
          'ai.git.pr_merged': 0,
        });
      });

      it('counts each session only under its own id, as a stale id and then the corrected one report', async () => {
        const tracker = new GitEfficiencyTracker();
        earlierSessionMadeAPr(tracker);
        tracker.recordToolCall(
          makeRecord({
            sessionId: 'sess-b',
            toolName: 'mcp__github__create_pull_request',
            createdPrNumber: '8',
            timestamp: 60_000,
          }),
        );

        expect(await gitGauges(tracker, 'sess-a')).toEqual({
          'ai.git.commit_count': 1,
          'ai.git.push_count': 2,
          'ai.git.force_push_count': 1,
          'ai.git.pr_created': 1,
          'ai.git.pr_merged': 1,
        });
        expect(await gitGauges(tracker, 'sess-b')).toEqual({
          'ai.git.commit_count': 0,
          'ai.git.push_count': 0,
          'ai.git.force_push_count': 0,
          'ai.git.pr_created': 1,
          'ai.git.pr_merged': 0,
        });
      });

      it('sends every session a --local process drained under its local- id, as its cost is', async () => {
        const tracker = new GitEfficiencyTracker();
        earlierSessionMadeAPr(tracker);
        tracker.replayTimeline([
          {
            timestamp: 6_000,
            toolName: 'Bash',
            durationMs: 10,
            success: true,
            command: 'gh pr create --fill',
          },
        ]);
        tracker.hydrateGitLog([{ timestamp: 7_000, hash: 'abc1234' }]);
        tracker.recordToolCall(
          makeRecord({ sessionId: 'sess-b', command: 'git commit -m "b"', timestamp: 60_000 }),
        );

        expect(await gitGauges(tracker, 'local-1700000000000')).toEqual({
          'ai.git.commit_count': 2,
          'ai.git.push_count': 2,
          'ai.git.force_push_count': 1,
          'ai.git.pr_created': 1,
          'ai.git.pr_merged': 1,
        });
      });

      it('sends none of the sessions drained under a pending- id, which its adopted id reports', async () => {
        const tracker = new GitEfficiencyTracker();
        earlierSessionMadeAPr(tracker);

        expect(await gitGauges(tracker, 'pending-1700000000000')).toEqual({
          'ai.git.commit_count': 0,
          'ai.git.push_count': 0,
          'ai.git.force_push_count': 0,
          'ai.git.pr_created': 0,
          'ai.git.pr_merged': 0,
        });
      });

      it('leaves out a session a live --stdio engine owns when --local drains the shared store', async () => {
        const storeDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-git-local-'));
        try {
          const commit = (sessionId: string, toolUseId: string, timestamp: number): void => {
            const call = {
              tool: 'Bash',
              sessionId,
              toolUseId,
              toolInput: { command: 'git commit -m x' },
            };
            const buffer = resolve(storeDir, `buffer-${sessionId}.jsonl`);
            appendToHookBuffer(buffer, JSON.stringify({ ...call, mode: 'pre', timestamp }) + '\n');
            appendToHookBuffer(
              buffer,
              JSON.stringify({ ...call, mode: 'post', timestamp: timestamp + 10, success: true }) +
                '\n',
            );
          };
          commit('sess-owned', 'toolu_owned', 1_000);
          commit('sess-ownerless', 'toolu_ownerless', 2_000);
          writeFileSync(resolve(storeDir, 'active-sess-owned.pid'), String(process.pid));

          const tracker = new GitEfficiencyTracker();
          const processor = new HookEventProcessor({
            store: new LocalStore(storeDir),
            onRecord: (record) => tracker.recordToolCall(record),
            drainAllSessions: true,
          });
          processor.start();
          processor.stop();

          expect(await gitGauges(tracker, 'local-1700000000000')).toMatchObject({
            'ai.git.commit_count': 1,
          });
          expect(existsSync(resolve(storeDir, 'buffer-sess-owned.jsonl'))).toBe(true);
        } finally {
          rmSync(storeDir, { recursive: true, force: true });
        }
      });
    });

    it('emitSessionGauges is a no-op after stop()', async () => {
      const sessionTracker = new SessionTracker('stopped-session');
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/a.ts' }));

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker }));

      manager.start();
      await manager.stop();

      // At this point running=false. Calling emitSessionGauges should be a no-op.
      const recordMetricSpy = jest.spyOn(
        (
          manager as unknown as {
            metricSchedulers: { recordMetric: (...args: unknown[]) => void }[];
          }
        ).metricSchedulers[0],
        'recordMetric',
      );

      (manager as unknown as { emitSessionGauges(): void }).emitSessionGauges();

      expect(recordMetricSpy).not.toHaveBeenCalled();
      recordMetricSpy.mockRestore();
    });

    it('stop() emits final session gauges before marking as stopped', async () => {
      const sessionTracker = new SessionTracker('final-gauge-session');
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/x.ts' }));

      const manager = new NrIngestManager(makeIngestOptions({ sessionTracker }));

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const metricNames = sentMetrics.map((m) => m.name);
      expect(metricNames).toContain('ai.session.duration_ms');
      expect(metricNames).toContain('ai.session.unique_files_read');
    });

    it('tags session gauge metrics with repo_url when configured (regression: teamAttrs previously omitted it)', async () => {
      const sessionTracker = new SessionTracker('repo-url-gauge-session');
      sessionTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/x.ts' }));

      const manager = new NrIngestManager(
        makeIngestOptions({ sessionTracker, repoUrl: 'https://github.com/org/repo' }),
      );

      manager.start();
      await manager.stop();

      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<
        Record<string, unknown>
      >;
      const durationMetric = sentMetrics.find((m) => m.name === 'ai.session.duration_ms')!;
      const attrs = durationMetric.attributes as Record<string, unknown>;
      expect(attrs.repo_url).toBe('https://github.com/org/repo');
    });

    it('emits aggregated proxy metrics (server_call_count, tool_popularity) sourced from proxyMetrics on stop', async () => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(
        makeProxyRecord({ serverName: 'nr-mcp-server', toolName: 'nr_observe_get_session_stats' }),
      );
      manager.ingestToolCall(
        makeProxyRecord({ serverName: 'nr-mcp-server', toolName: 'nr_observe_get_session_stats' }),
      );
      manager.ingestProxyRequest(
        makeProxyRequestRecord({ serverName: 'nr-mcp-server', method: 'tools/list' }),
      );

      manager.start();
      await manager.stop();

      expect(mockSendMetrics).toHaveBeenCalled();
      const sentMetrics = (mockSendMetrics.mock.calls[0] as unknown[])[0] as Array<{
        name: string;
        attributes?: Record<string, unknown>;
        value: { sum: number };
      }>;

      // 2 tool calls (recordProxyCall) + 1 discovery request (recordProxyRequest) — both
      // feed the same per-server call count.
      const callCountMetric = sentMetrics.find((m) => m.name === 'ai.mcp.server_call_count');
      expect(callCountMetric).toBeDefined();
      expect(callCountMetric!.value.sum).toBe(3);
      expect(callCountMetric!.attributes?.server).toBe('nr-mcp-server');

      const popularityMetric = sentMetrics.find((m) => m.name === 'ai.mcp.tool_popularity');
      expect(popularityMetric).toBeDefined();
      expect(popularityMetric!.value.sum).toBe(2);
      expect(popularityMetric!.attributes?.tool).toBe('nr_observe_get_session_stats');
      expect(popularityMetric!.attributes?.server).toBe('nr-mcp-server');
    });
  });

  describe('error handling', () => {
    it('NR API errors are logged, not thrown', async () => {
      mockSendEvents.mockResolvedValueOnce({
        success: false,
        statusCode: 500,
        retryCount: 3,
        error: 'Internal Server Error',
      } as { success: boolean; statusCode: number; retryCount: number });

      const manager = new NrIngestManager(makeIngestOptions());
      manager.ingestToolCall(makeRecord());

      manager.start();
      await manager.stop();
    });
  });

  describe('retry classification by HTTP status code', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('HTTP 400 — batch is dropped without re-queuing', async () => {
      const localSendEvents = jest
        .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
        .mockResolvedValueOnce({ success: false, statusCode: 400, retryCount: 0 })
        .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

      const manager = new NrIngestManager(
        makeIngestOptions({
          sendEventsFn: localSendEvents,
          eventHarvestIntervalMs: 5_000,
          logHarvestIntervalMs: 100_000,
        }),
      );
      manager.ingestToolCall(makeRecord());
      manager.start();

      // Trigger first harvest tick — sendEvents returns 400; classification wrapper
      // converts to success=true so HarvestScheduler does NOT re-queue the batch.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(localSendEvents).toHaveBeenCalledTimes(1);

      // stop() triggers final flush; retry buffer is empty so no second call.
      await manager.stop();
      expect(localSendEvents).toHaveBeenCalledTimes(1);
    });

    it('HTTP 403 — batch is dropped without re-queuing', async () => {
      const localSendEvents = jest
        .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
        .mockResolvedValueOnce({ success: false, statusCode: 403, retryCount: 0 })
        .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

      const manager = new NrIngestManager(
        makeIngestOptions({
          sendEventsFn: localSendEvents,
          eventHarvestIntervalMs: 5_000,
          logHarvestIntervalMs: 100_000,
        }),
      );
      manager.ingestToolCall(makeRecord());
      manager.start();

      await jest.advanceTimersByTimeAsync(5_000);
      expect(localSendEvents).toHaveBeenCalledTimes(1);

      await manager.stop();
      expect(localSendEvents).toHaveBeenCalledTimes(1);
    });

    it('HTTP 429 — batch is re-queued and delivered on next harvest', async () => {
      const localSendEvents = jest
        .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
        .mockResolvedValueOnce({ success: false, statusCode: 429, retryCount: 3 })
        .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

      const manager = new NrIngestManager(
        makeIngestOptions({
          sendEventsFn: localSendEvents,
          eventHarvestIntervalMs: 5_000,
          logHarvestIntervalMs: 100_000,
        }),
      );
      manager.ingestToolCall(makeRecord());
      manager.start();

      // First tick — sendEvents returns 429; HarvestScheduler re-queues the batch.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(localSendEvents).toHaveBeenCalledTimes(1);

      // stop() final flush picks up the re-queued batch and sends it successfully.
      await manager.stop();
      expect(localSendEvents).toHaveBeenCalledTimes(2);
    });

    it('HTTP 503 — batch is re-queued and delivered on next harvest', async () => {
      const localSendEvents = jest
        .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
        .mockResolvedValueOnce({ success: false, statusCode: 503, retryCount: 3 })
        .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

      const manager = new NrIngestManager(
        makeIngestOptions({
          sendEventsFn: localSendEvents,
          eventHarvestIntervalMs: 5_000,
          logHarvestIntervalMs: 100_000,
        }),
      );
      manager.ingestToolCall(makeRecord());
      manager.start();

      // First tick — sendEvents returns 503; HarvestScheduler re-queues the batch.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(localSendEvents).toHaveBeenCalledTimes(1);

      // stop() final flush picks up the re-queued batch and sends it successfully.
      await manager.stop();
      expect(localSendEvents).toHaveBeenCalledTimes(2);
    });
  });
});

describe('getEventSendHealth()', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts with zero failures and no timestamps', () => {
    const manager = new NrIngestManager(makeIngestOptions());
    expect(manager.getEventSendHealth()).toEqual({
      consecutiveFailures: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
    });
  });

  it('resets to 0 and stamps lastSuccessAt after a successful send', async () => {
    const localSendEvents = jest
      .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
      .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

    const manager = new NrIngestManager(
      makeIngestOptions({
        sendEventsFn: localSendEvents,
        eventHarvestIntervalMs: 5_000,
        logHarvestIntervalMs: 100_000,
      }),
    );
    manager.ingestToolCall(makeRecord());
    manager.start();

    await jest.advanceTimersByTimeAsync(5_000);

    const health = manager.getEventSendHealth();
    expect(health.consecutiveFailures).toBe(0);
    expect(health.lastSuccessAt).not.toBeNull();

    await manager.stop();
  });

  it('increments consecutiveFailures on a retryable failure (e.g. 503)', async () => {
    const localSendEvents = jest
      .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
      .mockResolvedValueOnce({ success: false, statusCode: 503, retryCount: 3 })
      .mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });

    const manager = new NrIngestManager(
      makeIngestOptions({
        sendEventsFn: localSendEvents,
        eventHarvestIntervalMs: 5_000,
        logHarvestIntervalMs: 100_000,
      }),
    );
    manager.ingestToolCall(makeRecord());
    manager.start();

    await jest.advanceTimersByTimeAsync(5_000);
    const health = manager.getEventSendHealth();
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastFailureAt).not.toBeNull();

    await manager.stop();
  });

  it('increments consecutiveFailures on a masked non-retryable failure (e.g. 403 cross-account mismatch)', async () => {
    const localSendEvents = jest
      .fn<() => Promise<{ success: boolean; statusCode: number; retryCount: number }>>()
      .mockResolvedValue({ success: false, statusCode: 403, retryCount: 0 });

    const manager = new NrIngestManager(
      makeIngestOptions({
        sendEventsFn: localSendEvents,
        eventHarvestIntervalMs: 5_000,
        logHarvestIntervalMs: 100_000,
      }),
    );
    manager.ingestToolCall(makeRecord());
    manager.start();

    // HarvestScheduler itself sees success=true (masked) and does NOT re-queue —
    // but getEventSendHealth() must still reflect the real underlying failure.
    await jest.advanceTimersByTimeAsync(5_000);
    const health = manager.getEventSendHealth();
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastFailureAt).not.toBeNull();

    await manager.stop();
  });
});

// ---------------------------------------------------------------------------
// codingTaskToNrEvent()
// ---------------------------------------------------------------------------

describe('codingTaskToNrEvent()', () => {
  it('serializes all standard fields with snake_case naming', () => {
    const task = makeTask();
    const event = codingTaskToNrEvent(task, { developer: 'dev1', appName: 'my-app' });

    expect(event.eventType).toBe('AiCodingTask');
    expect(event.task_id).toBe('task-001');
    expect(event.developer).toBe('dev1');
    expect(event.app_name).toBe('my-app');
    expect(event.duration_ms).toBe(60_000);
    expect(event.tool_call_count).toBe(3);
    expect(event.lines_added).toBe(15);
    expect(event.lines_removed).toBe(5);
    expect(event.bash_commands_run).toBe(1);
    expect(event.tests_run).toBe(2);
    expect(event.tests_passed).toBe(2);
    expect(event.build_run).toBe(1);
    expect(event.build_passed).toBe(1);
    expect(event.estimated_cost_usd).toBe(0.004);
    expect(event.tokens_used).toBe(1200);
    expect(event.asked_user_questions).toBe(0);
    expect(event.sub_agents_spawned).toBe(0);
  });

  it('stamps outcome_type and model when provided', () => {
    const task = makeTask();
    const event = codingTaskToNrEvent(task, {
      developer: 'd',
      appName: 'a',
      outcomeType: 'bug_fix',
      model: 'claude-sonnet-5',
    });

    expect(event.outcome_type).toBe('bug_fix');
    expect(event.model).toBe('claude-sonnet-5');
  });

  it('omits outcome_type and model when absent or null', () => {
    const task = makeTask();
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a', model: null });

    expect(event).not.toHaveProperty('outcome_type');
    expect(event).not.toHaveProperty('model');
  });

  it('emits files_read and files_modified as counts, not arrays', () => {
    const task = makeTask({ filesRead: ['/a.ts', '/b.ts', '/c.ts'], filesModified: ['/b.ts'] });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.files_read).toBe(3);
    expect(event.files_modified).toBe(1);
  });

  it('preserves timestamps in milliseconds', () => {
    const task = makeTask({ endTime: 1_700_000_060_000, startTime: 1_700_000_000_000 });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.timestamp).toBe(1_700_000_060_000);
    expect(event.start_time).toBe(1_700_000_000_000);
    expect(event.end_time).toBe(1_700_000_060_000);
  });

  it('sets session_id from the resolved sessionTraceId, not the tool call record', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ sessionId: 'sess-from-record' })],
    });
    // No sessionTraceId provided — there is no fallback to firstRecord.sessionId
    // because the MCP no longer fabricates its own ID; the resolved Claude Code
    // session_id is shared across all events of a session.
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('session_id');

    const eventWithTrace = codingTaskToNrEvent(task, {
      developer: 'd',
      appName: 'a',
      sessionTraceId: 'real-claude-session-id',
    });
    expect(eventWithTrace.session_id).toBe('real-claude-session-id');
  });

  it('omits session_id when tool calls array is empty', () => {
    const task = makeTask({ toolCalls: [] });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('session_id');
  });

  it('sets estimated_cost_usd to 0 when estimatedCostUsd is null', () => {
    const task = makeTask({ estimatedCostUsd: null });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.estimated_cost_usd).toBe(0);
  });

  it('reads platform from the first tool call record', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ platform: 'cursor' } as Partial<ToolCallRecord>)],
    });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.platform).toBe('cursor');
  });

  it('defaults platform to claude-code when tool calls are empty', () => {
    const task = makeTask({ toolCalls: [] });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.platform).toBe('claude-code');
  });

  it('tags cost_authority=external when companionMode is on and platform is claude-code', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ platform: 'claude-code' } as Partial<ToolCallRecord>)],
    });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a', companionMode: true });

    expect(event.cost_authority).toBe('external');
  });

  it('does NOT tag cost_authority when platform is not claude-code, even with companionMode on', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ platform: 'cursor' } as Partial<ToolCallRecord>)],
    });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a', companionMode: true });

    expect(event).not.toHaveProperty('cost_authority');
  });

  it('does NOT tag cost_authority when companionMode is off', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ platform: 'claude-code' } as Partial<ToolCallRecord>)],
    });
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('cost_authority');
  });

  it('includes event_version: 1 on AiCodingTask', () => {
    const task = makeTask();
    const event = codingTaskToNrEvent(task, { developer: 'd', appName: 'a' });

    expect(event.event_version).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager.ingestCodingTask()
// ---------------------------------------------------------------------------

describe('NrIngestManager.ingestCodingTask()', () => {
  it('queues an AiCodingTask event that is flushed on stop()', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalled();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const taskEvent = sentEvents.find((e) => e.eventType === 'AiCodingTask');
    expect(taskEvent).toBeDefined();
    expect(taskEvent!.task_id).toBe('task-001');
    expect(taskEvent!.estimated_cost_usd).toBe(0.004);
  });

  it('task event is queued alongside AiToolCall events in the same batch', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName: 'Read' }));
    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const eventTypes = sentEvents.map((e) => e.eventType);
    expect(eventTypes).toContain('AiToolCall');
    expect(eventTypes).toContain('AiCodingTask');
  });
});

// ---------------------------------------------------------------------------
// antiPatternToNrEvent()
// ---------------------------------------------------------------------------

describe('antiPatternToNrEvent()', () => {
  it('serializes required fields', () => {
    const pattern = makePattern();
    const event = antiPatternToNrEvent(pattern, {
      developer: 'dev1',
      appName: 'my-app',
      sessionId: 'sess-001',
      platform: 'claude-code',
      taskId: 'task-001',
    });

    expect(event.eventType).toBe('AiAntiPattern');
    expect(event.type).toBe('thrashing');
    expect(event.task_id).toBe('task-001');
    expect(event.developer).toBe('dev1');
    expect(event.app_name).toBe('my-app');
    expect(event.platform).toBe('claude-code');
    expect(event.session_id).toBe('sess-001');
    expect(event.suggestion).toBe('Consider reviewing your approach before retrying');
  });

  it('omits optional fields when undefined', () => {
    const pattern = makePattern({ type: 're_reading' });
    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-002',
    });

    expect(event).not.toHaveProperty('session_id');
    expect(event).not.toHaveProperty('file');
    expect(event).not.toHaveProperty('command');
    expect(event).not.toHaveProperty('iterations');
    expect(event).not.toHaveProperty('read_count');
    expect(event).not.toHaveProperty('repeat_count');
    expect(event).not.toHaveProperty('edit_count');
    expect(event).not.toHaveProperty('agent_count');
  });

  it('includes optional fields when defined', () => {
    const pattern = makePattern({
      type: 'thrashing',
      file: '/src/foo.ts',
      iterations: 4,
    });
    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-003',
    });

    expect(event.file).toBe('/src/foo.ts');
    expect(event.iterations).toBe(4);
  });

  it('maps readCount to read_count and repeatCount to repeat_count', () => {
    const pattern = makePattern({ type: 're_reading', readCount: 5, repeatCount: 3 });
    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-004',
    });

    expect(event.read_count).toBe(5);
    expect(event.repeat_count).toBe(3);
    expect(event).not.toHaveProperty('readCount');
    expect(event).not.toHaveProperty('repeatCount');
  });

  it('maps editCount to edit_count and agentCount to agent_count', () => {
    const pattern = makePattern({ type: 'blind_editing', editCount: 6, agentCount: 2 });
    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-005',
    });

    expect(event.edit_count).toBe(6);
    expect(event.agent_count).toBe(2);
  });

  it('defaults platform to claude-code when not provided', () => {
    const event = antiPatternToNrEvent(makePattern(), {
      developer: 'd',
      appName: 'a',
      taskId: 'task-006',
    });

    expect(event.platform).toBe('claude-code');
  });

  it('redacts secrets in pattern.file and pattern.command', () => {
    const SECRET_TOKEN = 'sk-test-deadbeef0123456789abcdef0123456789';
    const pattern = makePattern({
      type: 'thrashing',
      file: `/src/foo.ts?token=${SECRET_TOKEN}`,
      command: `curl -H "Authorization: Bearer ${SECRET_TOKEN}"`,
    });

    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-redact',
    });

    expect(event.file as string).not.toContain(SECRET_TOKEN);
    expect(event.command as string).not.toContain(SECRET_TOKEN);
    expect(event.file as string).toContain('[REDACTED]');
    expect(event.command as string).toContain('[REDACTED]');
  });

  it('timestamp is in milliseconds', () => {
    const before = Date.now();
    const event = antiPatternToNrEvent(makePattern(), {
      developer: 'd',
      appName: 'a',
      taskId: 'task-007',
    });
    const after = Date.now();

    expect(event.timestamp as number).toBeGreaterThanOrEqual(before);
    expect(event.timestamp as number).toBeLessThanOrEqual(after);
  });

  it('includes event_version: 1 on AiAntiPattern', () => {
    const pattern = makePattern();
    const event = antiPatternToNrEvent(pattern, {
      developer: 'd',
      appName: 'a',
      taskId: 'task-008',
    });

    expect(event.event_version).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager.ingestAntiPattern()
// ---------------------------------------------------------------------------

describe('NrIngestManager.ingestAntiPattern()', () => {
  it('queues an AiAntiPattern event that is flushed on stop()', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestAntiPattern(makePattern({ type: 'stuck_loop' }), {
      sessionId: 'sess-001',
      platform: 'claude-code',
      taskId: 'task-001',
    });
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalled();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const patternEvent = sentEvents.find((e) => e.eventType === 'AiAntiPattern');
    expect(patternEvent).toBeDefined();
    expect(patternEvent!.type).toBe('stuck_loop');
    expect(patternEvent!.task_id).toBe('task-001');
  });

  it('a task with no detected patterns emits zero AiAntiPattern events', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    // Ingest a coding task but no anti-patterns
    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const patternEvents = sentEvents.filter((e) => e.eventType === 'AiAntiPattern');
    expect(patternEvents).toHaveLength(0);
  });

  it('multiple patterns for the same task are all queued', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    const context = { sessionId: 'sess-001', platform: 'claude-code', taskId: 'task-001' };

    manager.ingestAntiPattern(makePattern({ type: 'thrashing' }), context);
    manager.ingestAntiPattern(makePattern({ type: 're_reading' }), context);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const patternEvents = sentEvents.filter((e) => e.eventType === 'AiAntiPattern');
    expect(patternEvents).toHaveLength(2);
    const types = patternEvents.map((e) => e.type);
    expect(types).toContain('thrashing');
    expect(types).toContain('re_reading');
  });
});

// ---------------------------------------------------------------------------
// retryAlertToNrEvent()
// ---------------------------------------------------------------------------

describe('retryAlertToNrEvent()', () => {
  it('serializes required fields', () => {
    const alert = makeThrashingAlert();
    const event = retryAlertToNrEvent(alert, {
      developer: 'dev1',
      appName: 'my-app',
      sessionId: 'trace-id',
      platform: 'claude-code',
    });

    expect(event.eventType).toBe('AiRetryAlert');
    expect(event.tool_name).toBe('Bash');
    expect(event.occurrences).toBe(3);
    expect(event.window_size).toBe(5);
    expect(event.similarity).toBe(1);
    expect(event.tokens_wasted).toBe(42);
    expect(event.developer).toBe('dev1');
    expect(event.app_name).toBe('my-app');
    expect(event.platform).toBe('claude-code');
    expect(event.timestamp).toBe(1_700_000_000_000);
  });

  it('includes event_version: 1', () => {
    const event = retryAlertToNrEvent(makeThrashingAlert(), { developer: 'd', appName: 'a' });

    expect(event.event_version).toBe(1);
  });

  it('session_id comes from attrs.sessionId, not alert.sessionId', () => {
    // Same single-source-of-truth convention as antiPatternToNrEvent — see
    // "NrIngestManager.ingestRetryAlert: sessionTraceId takes precedence
    // over alert.sessionId" below for why.
    const alert = makeThrashingAlert({ sessionId: 'alert-own-session' });
    const event = retryAlertToNrEvent(alert, {
      developer: 'd',
      appName: 'a',
      sessionId: 'trace-id',
    });

    expect(event.session_id).toBe('trace-id');
  });

  it('omits session_id when attrs.sessionId is undefined', () => {
    const event = retryAlertToNrEvent(makeThrashingAlert(), {
      developer: 'd',
      appName: 'a',
    });

    expect(event).not.toHaveProperty('session_id');
  });

  it('defaults platform to claude-code when not provided', () => {
    const event = retryAlertToNrEvent(makeThrashingAlert(), {
      developer: 'd',
      appName: 'a',
    });

    expect(event.platform).toBe('claude-code');
  });

  it('includes team/project/org/repo attribution when provided', () => {
    const event = retryAlertToNrEvent(makeThrashingAlert(), {
      developer: 'd',
      appName: 'a',
      teamId: 'team-1',
      projectId: 'proj-1',
      orgId: 'org-1',
      repoUrl: 'https://github.com/org/repo',
    });

    expect(event.team_id).toBe('team-1');
    expect(event.project_id).toBe('proj-1');
    expect(event.org_id).toBe('org-1');
    expect(event.repo_url).toBe('https://github.com/org/repo');
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager.ingestRetryAlert()
// ---------------------------------------------------------------------------

describe('NrIngestManager.ingestRetryAlert()', () => {
  it('queues an AiRetryAlert event that is flushed on stop()', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestRetryAlert(makeThrashingAlert(), { platform: 'claude-code' });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const retryEvent = sentEvents.find((e) => e.eventType === 'AiRetryAlert');
    expect(retryEvent).toBeDefined();
    expect(retryEvent!.tool_name).toBe('Bash');
  });

  it('sessionTraceId takes precedence over alert.sessionId', async () => {
    const manager = new NrIngestManager({
      ...makeIngestOptions(),
      sessionTraceId: 'the-trace-id',
    });

    manager.ingestRetryAlert(makeThrashingAlert({ sessionId: 'a-different-session' }));
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const retryEvent = sentEvents.find((e) => e.eventType === 'AiRetryAlert');
    expect(retryEvent?.session_id).toBe('the-trace-id');
  });

  it('includes repo_url on the queued event when configured', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({ repoUrl: 'https://github.com/org/repo' }),
    );

    manager.ingestRetryAlert(makeThrashingAlert());
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const retryEvent = sentEvents.find((e) => e.eventType === 'AiRetryAlert');
    expect(retryEvent?.repo_url).toBe('https://github.com/org/repo');
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager.ingestTurnCost()
// ---------------------------------------------------------------------------

describe('NrIngestManager.ingestTurnCost()', () => {
  it('queues one AiTurnCost event per call in the turn, flushed on stop()', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({
      calls: [
        { toolUseId: 'toolu_001', toolName: 'Read', skill: null },
        {
          toolUseId: 'toolu_002',
          toolName: 'Skill',
          skill: { name: 'code-review', source: 'tool', runId: 'run-1' } as const,
        },
      ],
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001', 'toolu_002'],
        toolNames: ['Read', 'Skill'],
        inputTokens: 20_000,
        outputTokens: 4_000,
        cacheReadTokens: 200,
        cacheCreationTokens: 100,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.12,
        costPerToolCall: 0.06,
        sessionId: 'sess-001',
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const turnCostEvents = sentEvents.filter((e) => e.eventType === 'AiTurnCost');
    expect(turnCostEvents).toHaveLength(2);
  });

  it('emits one event per call with documented fields', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({
      id: 'turn-id-123',
      calls: [{ toolUseId: 'toolu_001', toolName: 'Read', skill: null }],
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001'],
        toolNames: ['Read'],
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.06,
        costPerToolCall: 0.06,
        sessionId: 'sess-001',
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event).toBeDefined();
    expect(event!.event_version).toBe(1);
    expect(event!.turn_id).toBe('turn-id-123');
    expect(event!.tool_use_id).toBe('toolu_001');
    expect(event!.tool).toBe('Read');
    expect(event!.cost_usd).toBeCloseTo(0.06, 10);
    expect(event!.turn_cost_usd).toBeCloseTo(0.06, 10);
    expect(event!.turn_tool_call_count).toBe(1);
    expect(event!.model).toBe('claude-sonnet-4-20250514');
    expect(event!.developer).toBe('test-dev');
    expect(event!.app_name).toBe('test-app');
    expect(event!.platform).toBe('claude-code');
  });

  it('skill_name appears only on Skill rows and is redacted when secret-shaped', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const secretSkillName = 'sk_test_' + 'a'.repeat(30);

    const turn = makeClosedTurn({
      calls: [
        { toolUseId: 'toolu_001', toolName: 'Read', skill: null },
        {
          toolUseId: 'toolu_002',
          toolName: 'Skill',
          skill: { name: secretSkillName, source: 'tool', runId: 'run-1' } as const,
        },
      ],
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001', 'toolu_002'],
        toolNames: ['Read', 'Skill'],
        inputTokens: 20_000,
        outputTokens: 4_000,
        cacheReadTokens: 200,
        cacheCreationTokens: 100,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.12,
        costPerToolCall: 0.06,
        sessionId: 'sess-001',
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const readEvent = sentEvents.find((e) => e.eventType === 'AiTurnCost' && e.tool === 'Read');
    const skillEvent = sentEvents.find((e) => e.eventType === 'AiTurnCost' && e.tool === 'Skill');

    expect(readEvent).not.toHaveProperty('skill_name');
    expect(skillEvent!.skill_name).not.toBe(secretSkillName);
    expect(skillEvent!.skill_name).toBeDefined();
  });

  it('sum(cost_usd) equals turn_cost_usd and token fields sum correctly', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({
      calls: [
        { toolUseId: 'toolu_001', toolName: 'Read', skill: null },
        {
          toolUseId: 'toolu_002',
          toolName: 'Skill',
          skill: { name: 'code-review', source: 'tool', runId: 'run-1' } as const,
        },
      ],
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001', 'toolu_002'],
        toolNames: ['Read', 'Skill'],
        inputTokens: 20_000,
        outputTokens: 4_000,
        cacheReadTokens: 200,
        cacheCreationTokens: 100,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.12,
        costPerToolCall: 0.06,
        sessionId: 'sess-001',
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const turnCostEvents = sentEvents.filter((e) => e.eventType === 'AiTurnCost');

    let sumCost = 0;
    let sumInputTokens = 0;
    let sumOutputTokens = 0;
    let sumCacheReadTokens = 0;
    let sumCacheCreationTokens = 0;

    for (const event of turnCostEvents) {
      sumCost += (event.cost_usd as number) ?? 0;
      sumInputTokens += (event.input_tokens as number) ?? 0;
      sumOutputTokens += (event.output_tokens as number) ?? 0;
      sumCacheReadTokens += (event.cache_read_tokens as number) ?? 0;
      sumCacheCreationTokens += (event.cache_creation_tokens as number) ?? 0;
    }

    expect(sumCost).toBeCloseTo(0.12, 9);
    expect(sumInputTokens).toBeCloseTo(20_000, 9);
    expect(sumOutputTokens).toBeCloseTo(4_000, 9);
    expect(sumCacheReadTokens).toBeCloseTo(200, 9);
    expect(sumCacheCreationTokens).toBeCloseTo(100, 9);
  });

  it('cost_authority is external only when companionMode and platform is claude-code', async () => {
    const manager1 = new NrIngestManager(
      makeIngestOptions({
        companionMode: true,
      }),
    );
    const turn1 = makeClosedTurn({ platform: 'claude-code' });
    manager1.ingestTurnCost(turn1);
    manager1.start();
    await manager1.stop();

    const sentEvents1 = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event1 = sentEvents1.find((e) => e.eventType === 'AiTurnCost');
    expect(event1!.cost_authority).toBe('external');

    mockSendEvents.mockClear();

    const manager2 = new NrIngestManager(
      makeIngestOptions({
        companionMode: true,
      }),
    );
    const turn2 = makeClosedTurn({ platform: 'copilot-app' });
    manager2.ingestTurnCost(turn2);
    manager2.start();
    await manager2.stop();

    const sentEvents2 = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event2 = sentEvents2.find((e) => e.eventType === 'AiTurnCost');
    expect(event2).not.toHaveProperty('cost_authority');

    mockSendEvents.mockClear();

    const manager3 = new NrIngestManager(
      makeIngestOptions({
        companionMode: false,
      }),
    );
    const turn3 = makeClosedTurn({ platform: 'claude-code' });
    manager3.ingestTurnCost(turn3);
    manager3.start();
    await manager3.stop();

    const sentEvents3 = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event3 = sentEvents3.find((e) => e.eventType === 'AiTurnCost');
    expect(event3).not.toHaveProperty('cost_authority');
  });

  it('session_id is attribution.sessionId when present', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001'],
        toolNames: ['Read'],
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.06,
        costPerToolCall: 0.06,
        sessionId: 'my-session-id',
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event!.session_id).toBe('my-session-id');
  });

  it('session_id falls back to sessionTraceId when attribution.sessionId is null', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        sessionTraceId: 'trace-id-from-manager',
      }),
    );

    const turn = makeClosedTurn({
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001'],
        toolNames: ['Read'],
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.06,
        costPerToolCall: 0.06,
        sessionId: null,
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event!.session_id).toBe('trace-id-from-manager');
  });

  it('session_id is omitted when both attribution.sessionId and sessionTraceId are null/undefined', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({
      attribution: {
        turnId: 'turn-001',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_010_000,
        toolCalls: ['toolu_001'],
        toolNames: ['Read'],
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        model: 'claude-sonnet-4-20250514',
        estimatedCostUsd: 0.06,
        costPerToolCall: 0.06,
        sessionId: null,
      },
    });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event).not.toHaveProperty('session_id');
  });

  it('platform defaults to claude-code when undefined on the turn', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    const turn = makeClosedTurn({ platform: undefined });

    manager.ingestTurnCost(turn);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event!.platform).toBe('claude-code');
  });

  it('does not tag cost_authority under companionMode when the turn carries no platform stamp', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ companionMode: true }));
    manager.ingestTurnCost(makeClosedTurn({ platform: undefined }));
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const event = sentEvents.find((e) => e.eventType === 'AiTurnCost');

    expect(event!.platform).toBe('claude-code');
    expect(event!.cost_authority).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Session trace ID propagation
// ---------------------------------------------------------------------------

describe('session trace ID propagation', () => {
  const TRACE_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('toolCallToNrEvent: uses sessionTraceId when provided, ignoring record.sessionId', () => {
    const record = makeRecord({ sessionId: 'old-session-id' });
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      sessionTraceId: TRACE_ID,
    });
    expect(event.session_id).toBe(TRACE_ID);
  });

  it('toolCallToNrEvent: omits session_id when neither sessionTraceId nor record.sessionId is set', () => {
    const record = makeRecord({ sessionId: undefined });
    const event = toolCallToNrEvent(record, { developer: 'dev', appName: 'app' });
    expect(event.session_id).toBeUndefined();
  });

  it('codingTaskToNrEvent: uses sessionTraceId when provided', () => {
    const task = makeTask();
    const event = codingTaskToNrEvent(task, {
      developer: 'dev',
      appName: 'app',
      sessionTraceId: TRACE_ID,
    });
    expect(event.session_id).toBe(TRACE_ID);
  });

  it('codingTaskToNrEvent: omits session_id when sessionTraceId is absent', () => {
    const task = makeTask({
      toolCalls: [makeRecord({ sessionId: 'record-session-id' })],
    });
    const event = codingTaskToNrEvent(task, { developer: 'dev', appName: 'app' });
    // No longer falls back to firstRecord.sessionId. The resolved
    // sessionTraceId is the single source of truth for session_id on events.
    expect(event).not.toHaveProperty('session_id');
  });

  it('antiPatternToNrEvent: emits session_id from attrs.sessionId', () => {
    const pattern = makePattern();
    const event = antiPatternToNrEvent(pattern, {
      developer: 'dev',
      appName: 'app',
      sessionId: TRACE_ID,
      taskId: 'task-1',
    });
    expect(event.session_id).toBe(TRACE_ID);
  });

  it("NrIngestManager.ingestToolCall: prefers the record's own sessionId as session_id on AiToolCall event", async () => {
    const manager = new NrIngestManager({
      ...makeIngestOptions(),
      sessionTraceId: TRACE_ID,
    });
    manager.ingestToolCall(makeRecord({ sessionId: 'record-own-id' }));
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const toolCallEvent = sentEvents.find((e) => e.eventType === 'AiToolCall');
    expect(toolCallEvent?.session_id).toBe('record-own-id');
  });

  it('NrIngestManager.ingestToolCall: falls back to sessionTraceId as session_id when the record has no sessionId', async () => {
    const manager = new NrIngestManager({
      ...makeIngestOptions(),
      sessionTraceId: TRACE_ID,
    });
    manager.ingestToolCall(makeRecord({ sessionId: null }));
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const toolCallEvent = sentEvents.find((e) => e.eventType === 'AiToolCall');
    expect(toolCallEvent?.session_id).toBe(TRACE_ID);
  });

  it('NrIngestManager.ingestAntiPattern: sessionTraceId takes precedence over context.sessionId', async () => {
    const manager = new NrIngestManager({
      ...makeIngestOptions(),
      sessionTraceId: TRACE_ID,
    });
    manager.ingestAntiPattern(makePattern(), { sessionId: 'context-id', taskId: 'task-1' });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const patternEvent = sentEvents.find((e) => e.eventType === 'AiAntiPattern');
    expect(patternEvent?.session_id).toBe(TRACE_ID);
  });

  it('isProxyToolCall: returns true for valid proxy record', () => {
    const record = makeProxyRecord();
    expect(isProxyToolCall(record)).toBe(true);
  });

  it('isProxyToolCall: returns false when serverName is null', () => {
    const record = makeProxyRecord({ serverName: null as unknown as string });
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('isProxyToolCall: returns false when serverName is not a string', () => {
    const record = makeProxyRecord({ serverName: 123 as unknown as string });
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('isProxyToolCall: returns false when upstreamLatencyMs is null', () => {
    const record = makeProxyRecord({ upstreamLatencyMs: null as unknown as number });
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('isProxyToolCall: returns false when upstreamLatencyMs is not a number', () => {
    const record = makeProxyRecord({ upstreamLatencyMs: 'broken' as unknown as number });
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('isProxyToolCall: returns false when serverName is missing', () => {
    const record = makeRecord({ upstreamLatencyMs: 10 } as Partial<ToolCallRecord>);
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('isProxyToolCall: returns false when upstreamLatencyMs is missing', () => {
    const record = makeRecord({ serverName: 'test-server' } as Partial<ToolCallRecord>);
    expect(isProxyToolCall(record)).toBe(false);
  });

  it('proxyToolCallToNrEvent: prefers record.sessionId (the real per-connection id) over sessionTraceId', () => {
    const record = makeProxyRecord({ sessionId: 'proxy-conn-abc' });
    const event = proxyToolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      sessionTraceId: TRACE_ID,
    });
    expect(event.session_id).toBe('proxy-conn-abc');
  });

  it('proxyToolCallToNrEvent: falls back to sessionTraceId when record.sessionId is null', () => {
    const record = makeProxyRecord({ sessionId: null });
    const event = proxyToolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      sessionTraceId: TRACE_ID,
    });
    expect(event.session_id).toBe(TRACE_ID);
  });

  it('proxyToolCallToNrEvent: omits session_id when neither sessionTraceId nor record.sessionId is set', () => {
    const record = makeProxyRecord({ sessionId: undefined });
    const event = proxyToolCallToNrEvent(record, { developer: 'dev', appName: 'app' });
    expect(event.session_id).toBeUndefined();
  });

  it('proxyToolCallToNrEvent: includes event_version: 1 on AiMcpToolCall', () => {
    const record = makeProxyRecord();
    const event = proxyToolCallToNrEvent(record, { developer: 'dev', appName: 'app' });
    expect(event.event_version).toBe(1);
  });

  it('NrIngestManager.ingestBudgetWarning: emits session_id from sessionTraceId', async () => {
    const manager = new NrIngestManager({
      ...makeIngestOptions(),
      sessionTraceId: TRACE_ID,
    });
    manager.ingestBudgetWarning({
      period: 'session',
      thresholdPct: 80,
      spentUsd: 8,
      budgetUsd: 10,
      timestamp: Date.now(),
    });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const budgetEvent = sentEvents.find((e) => e.eventType === 'AiBudgetWarning');
    expect(budgetEvent?.session_id).toBe(TRACE_ID);
  });

  it('NrIngestManager.ingestBudgetWarning: omits session_id when no sessionTraceId', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestBudgetWarning({
      period: 'daily',
      thresholdPct: 100,
      spentUsd: 10,
      budgetUsd: 10,
      timestamp: Date.now(),
    });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const budgetEvent = sentEvents.find((e) => e.eventType === 'AiBudgetWarning');
    expect(budgetEvent?.session_id).toBeUndefined();
  });

  it('NrIngestManager.ingestBudgetWarning: includes event_version: 1 on AiBudgetWarning', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestBudgetWarning({
      period: 'session',
      thresholdPct: 50,
      spentUsd: 5,
      budgetUsd: 10,
      timestamp: Date.now(),
    });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const budgetEvent = sentEvents.find((e) => e.eventType === 'AiBudgetWarning');
    expect(budgetEvent?.event_version).toBe(1);
  });

  it('toolCallToNrEvent: includes team_id when teamId is non-null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      teamId: 'engineering',
    });
    expect(event.team_id).toBe('engineering');
  });

  it('toolCallToNrEvent: omits team_id when teamId is null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      teamId: null,
    });
    expect(event.team_id).toBeUndefined();
  });

  it('toolCallToNrEvent: includes project_id when projectId is non-null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      projectId: 'myorg/myrepo',
    });
    expect(event.project_id).toBe('myorg/myrepo');
  });

  it('toolCallToNrEvent: omits project_id when projectId is null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      projectId: null,
    });
    expect(event.project_id).toBeUndefined();
  });

  it('toolCallToNrEvent: includes org_id when orgId is non-null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      orgId: 'acme-corp',
    });
    expect(event.org_id).toBe('acme-corp');
  });

  it('toolCallToNrEvent: omits org_id when orgId is null', () => {
    const record = makeRecord();
    const event = toolCallToNrEvent(record, {
      developer: 'dev',
      appName: 'app',
      orgId: null,
    });
    expect(event.org_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// workflowRunToNrEvent() + NrIngestManager.ingestWorkflowRun()
// ---------------------------------------------------------------------------

function makeWorkflowRun(overrides?: Partial<WorkflowRunMetrics>): WorkflowRunMetrics {
  return {
    workflow_run_id: 'toolu_agent_001',
    run_source: 'agent_tool',
    session_id: 'sess-001',
    workflow_name: 'lookup-foo',
    subagent_type: 'general-purpose',
    agent_name: 'lookup-foo',
    agent_model: 'claude-opus-4-7',
    agent_description: 'Look up foo in the codebase',
    run_in_background: false,
    started_at: 1_700_000_000_000,
    duration_ms: 12_500,
    agent_count: 1,
    total_tokens: 0,
    declared_phases: null,
    observed_phases: 0,
    incomplete: false,
    tool_call_count: 7,
    child_agent_count: 0,
    status: 'completed',
    exit_error: null,
    ...overrides,
  };
}

describe('workflowRunToNrEvent()', () => {
  it('serializes all standard fields with snake_case naming', () => {
    const run = makeWorkflowRun();
    const event = workflowRunToNrEvent(run, { developer: 'dev1', appName: 'my-app' });

    expect(event.eventType).toBe('AiWorkflowRun');
    expect(event.workflow_run_id).toBe('toolu_agent_001');
    expect(event.developer).toBe('dev1');
    expect(event.app_name).toBe('my-app');
    expect(event.subagent_type).toBe('general-purpose');
    expect(event.agent_name).toBe('lookup-foo');
    expect(event.agent_model).toBe('claude-opus-4-7');
    expect(event.run_in_background).toBe(false);
    expect(event.started_at).toBe(1_700_000_000_000);
    expect(event.duration_ms).toBe(12_500);
    expect(event.tool_call_count).toBe(7);
    expect(event.child_agent_count).toBe(0);
    expect(event.status).toBe('completed');
  });

  it('uses started_at + duration_ms as the timestamp', () => {
    const run = makeWorkflowRun({ started_at: 1_700_000_000_000, duration_ms: 5_000 });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.timestamp).toBe(1_700_000_005_000);
  });

  it('redacts agent_description', () => {
    const run = makeWorkflowRun({
      agent_description: 'Use api key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.agent_description).not.toContain('sk-ant-api03-');
  });

  it('redacts agent_name', () => {
    const run = makeWorkflowRun({
      agent_name: 'Use api key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.agent_name).not.toContain('sk-ant-api03-');
  });

  it('redacts subagent_type and agent_model', () => {
    const run = makeWorkflowRun({
      subagent_type: 'Use api key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      agent_model: 'Use api key sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.subagent_type).not.toContain('sk-ant-api03-');
    expect(event.agent_model).not.toContain('sk-ant-api03-');
  });

  it('omits exit_error when null', () => {
    const event = workflowRunToNrEvent(makeWorkflowRun({ exit_error: null }), {
      developer: 'd',
      appName: 'a',
    });

    expect(event).not.toHaveProperty('exit_error');
  });

  it('redacts exit_error when defined', () => {
    const run = makeWorkflowRun({
      status: 'errored',
      exit_error: 'curl failed: https://example.com/?token=sk-ant-api03-secrets-here',
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.status).toBe('errored');
    expect(typeof event.exit_error).toBe('string');
    expect(event.exit_error).not.toContain('sk-ant-api03-');
  });

  it('prefers sessionTraceId over the metrics session_id when provided', () => {
    const run = makeWorkflowRun({ session_id: 'tracker-baked-in-id' });
    const event = workflowRunToNrEvent(run, {
      developer: 'd',
      appName: 'a',
      sessionTraceId: 'real-claude-session-id',
    });

    expect(event.session_id).toBe('real-claude-session-id');
  });

  it('falls back to the metrics session_id when sessionTraceId is absent', () => {
    const run = makeWorkflowRun({ session_id: 'tracker-baked-in-id' });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.session_id).toBe('tracker-baked-in-id');
  });

  it('omits session_id when both sources are empty', () => {
    const run = makeWorkflowRun({ session_id: '' });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event).not.toHaveProperty('session_id');
  });

  it('includes team_id, project_id, org_id when set', () => {
    const event = workflowRunToNrEvent(makeWorkflowRun(), {
      developer: 'd',
      appName: 'a',
      teamId: 'team-x',
      projectId: 'proj-y',
      orgId: 'org-z',
    });

    expect(event.team_id).toBe('team-x');
    expect(event.project_id).toBe('proj-y');
    expect(event.org_id).toBe('org-z');
  });

  it('tags cost_authority=external when companionMode is on', () => {
    const event = workflowRunToNrEvent(makeWorkflowRun(), {
      developer: 'd',
      appName: 'a',
      companionMode: true,
    });
    expect(event.cost_authority).toBe('external');
  });

  it('does NOT tag cost_authority when companionMode is off', () => {
    const event = workflowRunToNrEvent(makeWorkflowRun(), { developer: 'd', appName: 'a' });
    expect(event).not.toHaveProperty('cost_authority');
  });
});

describe('NrIngestManager.ingestWorkflowRun()', () => {
  it('queues an AiWorkflowRun event that is flushed on stop()', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestWorkflowRun(makeWorkflowRun());
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalled();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const workflowEvent = sentEvents.find((e) => e.eventType === 'AiWorkflowRun');
    expect(workflowEvent).toBeDefined();
    expect(workflowEvent!.workflow_run_id).toBe('toolu_agent_001');
    expect(workflowEvent!.duration_ms).toBe(12_500);
    expect(workflowEvent!.status).toBe('completed');
  });

  it('workflow event is queued alongside AiToolCall events in the same batch', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName: 'Agent', toolUseId: 'toolu_agent_001' }));
    manager.ingestWorkflowRun(makeWorkflowRun());
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const eventTypes = sentEvents.map((e) => e.eventType);
    expect(eventTypes).toContain('AiToolCall');
    expect(eventTypes).toContain('AiWorkflowRun');
  });
});

// ---------------------------------------------------------------------------
// PRD §7 — Script-driven AiWorkflowRun + AiSubagentTurn + AiObservabilityHealth
// ---------------------------------------------------------------------------

function makeScriptWorkflowRun(
  overrides?: Partial<ScriptWorkflowRunMetrics>,
): ScriptWorkflowRunMetrics {
  return {
    workflow_run_id: 'wf_abc12345-6dd',
    parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    task_id: 'task-1',
    workflow_name: 'sample',
    status: 'completed',
    default_model: 'claude-opus-4-7',
    started_at: 1781652144959,
    duration_ms: 745892,
    agent_count: 4,
    total_tokens: 826463,
    total_usd: 1.23,
    declared_phases: 3,
    observed_phases: 3,
    declared_parallel_widths: '[3,"dynamic"]',
    token_reconciliation_delta: 0.05,
    incomplete: false,
    backfilled: false,
    ...overrides,
  };
}

describe('scriptWorkflowRunToNrEvent()', () => {
  it('serialises the canonical fields with run_source=script', () => {
    const event = scriptWorkflowRunToNrEvent(makeScriptWorkflowRun(), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.eventType).toBe('AiWorkflowRun');
    expect(event.run_source).toBe('script');
    expect(event.workflow_run_id).toBe('wf_abc12345-6dd');
    expect(event.workflow_name).toBe('sample');
    expect(event.event_version).toBe(1);
  });

  it('omits total_usd when null (pricing miss)', () => {
    const event = scriptWorkflowRunToNrEvent(makeScriptWorkflowRun({ total_usd: null }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.total_usd).toBeUndefined();
  });

  it('does NOT redact declarative metadata (workflow_name)', () => {
    const event = scriptWorkflowRunToNrEvent(
      makeScriptWorkflowRun({ workflow_name: 'CustomerAcme' }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.workflow_name).toBe('CustomerAcme');
  });

  it('marks incomplete runs', () => {
    const event = scriptWorkflowRunToNrEvent(
      makeScriptWorkflowRun({ status: 'killed', incomplete: true }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.incomplete).toBe(true);
    expect(event.status).toBe('killed');
  });

  // An unfinished/killed run's duration is unknown, not a confirmed
  // 0ms — the event must omit duration_ms entirely (same treatment as the
  // total_usd-null case above) rather than reporting a false 0.
  it('omits duration_ms when null (unfinished/killed run), and falls back to started_at alone for the timestamp', () => {
    const event = scriptWorkflowRunToNrEvent(
      makeScriptWorkflowRun({ started_at: 1_700_000_000_000, duration_ms: null }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.duration_ms).toBeUndefined();
    expect(event.timestamp).toBe(1_700_000_000_000);
  });

  it('still includes a real duration_ms of 0, not conflated with unknown', () => {
    const event = scriptWorkflowRunToNrEvent(makeScriptWorkflowRun({ duration_ms: 0 }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.duration_ms).toBe(0);
  });

  it('tags cost_authority=external when companionMode is on', () => {
    const event = scriptWorkflowRunToNrEvent(makeScriptWorkflowRun(), {
      developer: 'd',
      appName: 'a',
      companionMode: true,
    });
    expect(event.cost_authority).toBe('external');
  });

  it('does NOT tag cost_authority when companionMode is off', () => {
    const event = scriptWorkflowRunToNrEvent(makeScriptWorkflowRun(), {
      developer: 'd',
      appName: 'a',
    });
    expect(event).not.toHaveProperty('cost_authority');
  });
});

describe('subagentTurnToNrEvent()', () => {
  function makeTurn(overrides?: Partial<SubagentTurnMetrics>): SubagentTurnMetrics {
    return {
      workflow_run_id: 'wf_abc12345-6dd',
      agent_id: 'a1234567890abcdef',
      parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      message_id: 'msg_1',
      turn_uuid: 'turn-uuid-1',
      timestamp_ms: 1781652144959,
      model: 'claude-opus-4-7',
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_tokens: 200,
      cache_read_tokens: 1000,
      reasoning_tokens: 0,
      usd: 0.001,
      stop_reason: 'end_turn',
      schema_fingerprint: 'abc123',
      ...overrides,
    };
  }

  it('serialises canonical fields with eventType AiSubagentTurn', () => {
    const event = subagentTurnToNrEvent(makeTurn(), { developer: 'd', appName: 'a' });
    expect(event.eventType).toBe('AiSubagentTurn');
    expect(event.event_version).toBe(1);
    expect(event.agent_id).toBe('a1234567890abcdef');
    expect(event.message_id).toBe('msg_1');
    expect(event.input_tokens).toBe(100);
  });

  it('omits usd when null (pricing miss)', () => {
    const event = subagentTurnToNrEvent(makeTurn({ usd: null }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.usd).toBeUndefined();
  });

  it('preserves model identifier verbatim (NOT redacted)', () => {
    const event = subagentTurnToNrEvent(makeTurn({ model: 'claude-opus-4-7-secretkey-pattern' }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.model).toBe('claude-opus-4-7-secretkey-pattern');
  });

  it('forwards reasoning_tokens for extended-thinking models', () => {
    const event = subagentTurnToNrEvent(makeTurn({ reasoning_tokens: 750 }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.reasoning_tokens).toBe(750);
  });

  it('tags cost_authority=external when companionMode is on (subagent turns are always Claude-Code-transcript-derived)', () => {
    const event = subagentTurnToNrEvent(makeTurn(), {
      developer: 'd',
      appName: 'a',
      companionMode: true,
    });
    expect(event.cost_authority).toBe('external');
  });

  it('does NOT tag cost_authority when companionMode is off', () => {
    const event = subagentTurnToNrEvent(makeTurn(), { developer: 'd', appName: 'a' });
    expect(event).not.toHaveProperty('cost_authority');
  });

  it('includes agent_type when present', () => {
    const event = subagentTurnToNrEvent(makeTurn({ agent_type: 'general-purpose' }), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.agent_type).toBe('general-purpose');
  });

  it('omits agent_type when absent (best-effort cross-reference miss)', () => {
    const event = subagentTurnToNrEvent(makeTurn(), { developer: 'd', appName: 'a' });
    expect(event).not.toHaveProperty('agent_type');
  });
});

describe('observabilityHealthToNrEvent()', () => {
  function makeHealth(overrides?: Partial<ObservabilityHealthMetrics>): ObservabilityHealthMetrics {
    return {
      timestamp: 1781652144959,
      watcher: 'subagent',
      files_watched: 3,
      lines_read: 27,
      bytes_read: 81920,
      parse_errors: 0,
      schema_drifts: 0,
      last_error: null,
      ...overrides,
    };
  }

  it('serialises base health fields', () => {
    const event = observabilityHealthToNrEvent(makeHealth(), { developer: 'd', appName: 'a' });
    expect(event.eventType).toBe('AiObservabilityHealth');
    expect(event.watcher).toBe('subagent');
    expect(event.files_watched).toBe(3);
    expect(event.event_version).toBe(1);
  });

  it('flattens lastError into code+class fields', () => {
    const event = observabilityHealthToNrEvent(
      makeHealth({ last_error: { code: 'EACCES', class: 'Error' } }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.last_error_code).toBe('EACCES');
    expect(event.last_error_class).toBe('Error');
  });

  it('forwards optional event/dimension/fingerprint when present', () => {
    const event = observabilityHealthToNrEvent(
      makeHealth({
        event: 'schema_drift',
        dimension: 'usage_keys',
        fingerprint: 'abc',
      }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.event).toBe('schema_drift');
    expect(event.dimension).toBe('usage_keys');
    expect(event.fingerprint).toBe('abc');
  });

  it('emits cost_self_check_delta_pct when present', () => {
    const event = observabilityHealthToNrEvent(
      makeHealth({ event: 'cost_self_check', cost_self_check_delta_pct: 7.3 }),
      { developer: 'd', appName: 'a' },
    );
    expect(event.cost_self_check_delta_pct).toBe(7.3);
  });
});

describe('NrIngestManager — new event types', () => {
  it('queues an AiSubagentTurn that is flushed', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestSubagentTurn({
      workflow_run_id: null,
      agent_id: 'a1234567890abcdef',
      parent_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      message_id: 'msg_1',
      turn_uuid: 'u',
      timestamp_ms: Date.now(),
      model: 'claude-opus-4-7',
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      reasoning_tokens: 0,
      usd: 0.0,
      stop_reason: null,
      schema_fingerprint: 'fp',
    });
    manager.start();
    await manager.stop();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.some((e) => e.eventType === 'AiSubagentTurn')).toBe(true);
  });

  it('queues an AiObservabilityHealth that is flushed', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestObservabilityHealth({
      timestamp: Date.now(),
      watcher: 'subagent',
      files_watched: 1,
      lines_read: 1,
      bytes_read: 100,
      parse_errors: 0,
      schema_drifts: 0,
      last_error: null,
    });
    manager.start();
    await manager.stop();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.some((e) => e.eventType === 'AiObservabilityHealth')).toBe(true);
  });

  it('AiWorkflowRun (agent_tool) and (script) coexist with distinct run_source', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestWorkflowRun(makeWorkflowRun());
    manager.ingestScriptWorkflowRun(makeScriptWorkflowRun());
    manager.start();
    await manager.stop();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const wfEvents = sentEvents.filter((e) => e.eventType === 'AiWorkflowRun');
    expect(wfEvents).toHaveLength(2);
    const sources = wfEvents.map((e) => e.run_source);
    expect(sources).toContain('agent_tool');
    expect(sources).toContain('script');
  });
});

// ---------------------------------------------------------------------------
// subagentTurnToNrEvent — focused test block
// ---------------------------------------------------------------------------

describe('subagentTurnToNrEvent', () => {
  function makeTurnMinimal(overrides?: Partial<SubagentTurnMetrics>): SubagentTurnMetrics {
    return {
      workflow_run_id: 'wf_focused_test',
      agent_id: 'agent-focused-01',
      parent_session_id: 'sess-parent-01',
      message_id: 'msg_focused_01',
      turn_uuid: 'turn-focused-01',
      timestamp_ms: 1_700_000_000_000,
      model: 'claude-sonnet-4',
      input_tokens: 1_000,
      output_tokens: 500,
      cache_creation_tokens: 200,
      cache_read_tokens: 3_000,
      reasoning_tokens: 100,
      usd: 0.005,
      stop_reason: 'end_turn',
      schema_fingerprint: 'fp_focused',
      ...overrides,
    };
  }

  it('eventType is AiSubagentTurn', () => {
    const event = subagentTurnToNrEvent(makeTurnMinimal(), { developer: 'd', appName: 'a' });
    expect(event.eventType).toBe('AiSubagentTurn');
  });

  it('all five token fields are mapped correctly', () => {
    const event = subagentTurnToNrEvent(makeTurnMinimal(), { developer: 'd', appName: 'a' });
    expect(event.input_tokens).toBe(1_000);
    expect(event.output_tokens).toBe(500);
    expect(event.cache_creation_tokens).toBe(200);
    expect(event.cache_read_tokens).toBe(3_000);
    expect(event.reasoning_tokens).toBe(100);
  });

  it('workflowRunId=null produces empty workflow_run_id string (not null)', () => {
    // The serializer maps null to '' so NRQL WHERE workflow_run_id IS NOT NULL is satisfied.
    const event = subagentTurnToNrEvent(makeTurnMinimal({ workflow_run_id: null }), {
      developer: 'd',
      appName: 'a',
    });
    // workflow_run_id must be present and falsy (empty string) rather than null.
    expect(event.workflow_run_id).toBeDefined();
    expect(event.workflow_run_id).not.toBeNull();
    expect(event.workflow_run_id).toBeFalsy();
  });

  it('developer and app_name are mapped from attrs', () => {
    const event = subagentTurnToNrEvent(makeTurnMinimal(), {
      developer: 'my-dev',
      appName: 'my-app',
    });
    expect(event.developer).toBe('my-dev');
    expect(event.app_name).toBe('my-app');
  });

  it('team_id / project_id / org_id included when provided', () => {
    const event = subagentTurnToNrEvent(makeTurnMinimal(), {
      developer: 'd',
      appName: 'a',
      teamId: 'team-1',
      projectId: 'proj-1',
      orgId: 'org-1',
    });
    expect(event.team_id).toBe('team-1');
    expect(event.project_id).toBe('proj-1');
    expect(event.org_id).toBe('org-1');
  });

  it('team_id / project_id / org_id omitted when null', () => {
    const event = subagentTurnToNrEvent(makeTurnMinimal(), {
      developer: 'd',
      appName: 'a',
      teamId: null,
      projectId: null,
      orgId: null,
    });
    expect(event.team_id).toBeUndefined();
    expect(event.project_id).toBeUndefined();
    expect(event.org_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// workflowRunToNrEvent — run_source discriminator test block
// ---------------------------------------------------------------------------

describe('workflowRunToNrEvent', () => {
  it('run_source=agent_tool → agent-specific fields present, run_source is agent_tool', () => {
    const run = makeWorkflowRun({
      run_source: 'agent_tool',
      subagent_type: 'researcher',
      agent_model: 'claude-opus-4',
      run_in_background: true,
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.run_source).toBe('agent_tool');
    expect(event.subagent_type).toBe('researcher');
    expect(event.agent_model).toBe('claude-opus-4');
    expect(event.run_in_background).toBe(true);
  });

  it('run_source=agent_tool → script-only fields (declared_phases, token_reconciliation_delta) not set', () => {
    const run = makeWorkflowRun({ run_source: 'agent_tool' });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    // workflowRunToNrEvent handles agent_tool runs — script-only fields are absent.
    expect(event).not.toHaveProperty('declared_phases');
    expect(event).not.toHaveProperty('token_reconciliation_delta');
  });

  it('exit_error goes through redactSensitive — secret is absent in output', () => {
    const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const run = makeWorkflowRun({
      exit_error: `HTTP 401: Authorization: Bearer ${SECRET}`,
    });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(typeof event.exit_error).toBe('string');
    expect(event.exit_error as string).not.toContain(SECRET);
    expect(event.exit_error as string).toContain('[REDACTED]');
  });

  it('incomplete: true surfaced via status for agent_tool runs', () => {
    // workflowRunToNrEvent (agent_tool path) does not emit `incomplete` directly;
    // the `incomplete` flag lives on ScriptWorkflowRunMetrics. For agent_tool runs,
    // callers distinguish incomplete runs via `status === 'errored'`.
    const run = makeWorkflowRun({ incomplete: true, status: 'errored' });
    const event = workflowRunToNrEvent(run, { developer: 'd', appName: 'a' });

    expect(event.status).toBe('errored');
    expect(event.run_source).toBe('agent_tool');
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager subagent methods
// ---------------------------------------------------------------------------

describe('NrIngestManager subagent methods', () => {
  it('ingestSubagentTurn() calls scheduler.addEvent with eventType AiSubagentTurn', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestSubagentTurn({
      workflow_run_id: 'wf_mgr_test',
      agent_id: 'agent-mgr-01',
      parent_session_id: 'sess-mgr-01',
      message_id: 'msg_mgr_01',
      turn_uuid: 'turn-mgr-01',
      timestamp_ms: Date.now(),
      model: 'claude-sonnet-4',
      input_tokens: 500,
      output_tokens: 250,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      reasoning_tokens: 0,
      usd: 0.002,
      stop_reason: 'end_turn',
      schema_fingerprint: 'fp_mgr',
    });
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalled();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const subagentEvent = sentEvents.find((e) => e.eventType === 'AiSubagentTurn');
    expect(subagentEvent).toBeDefined();
    expect(subagentEvent!.agent_id).toBe('agent-mgr-01');
    expect(subagentEvent!.input_tokens).toBe(500);
  });

  it('ingestWorkflowRun() calls scheduler.addEvent with eventType AiWorkflowRun', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestWorkflowRun(
      makeWorkflowRun({
        workflow_run_id: 'toolu_mgr_wf_001',
        status: 'completed',
        duration_ms: 8_000,
      }),
    );
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalled();
    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const wfEvent = sentEvents.find((e) => e.eventType === 'AiWorkflowRun');
    expect(wfEvent).toBeDefined();
    expect(wfEvent!.workflow_run_id).toBe('toolu_mgr_wf_001');
    expect(wfEvent!.status).toBe('completed');
    expect(wfEvent!.duration_ms).toBe(8_000);
  });
});

// ---------------------------------------------------------------------------
// subagentTokenEventToNrEvent()
// ---------------------------------------------------------------------------

function makeSubagentTokenEvent(overrides?: Partial<SubagentTokenEvent>): SubagentTokenEvent {
  return {
    mode: 'subagent_token',
    timestamp: 1_700_000_000_000,
    agentId: 'agent-tok-01',
    workflowRunId: 'wf_tok_001',
    messageId: 'msg_tok_01',
    model: 'claude-sonnet-4',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    },
    parentSessionId: 'sess-tok-01',
    ...overrides,
  };
}

describe('subagentTokenEventToNrEvent()', () => {
  it('serialises canonical fields with eventType AiSubagentTurn', () => {
    const event = subagentTokenEventToNrEvent(makeSubagentTokenEvent(), {
      developer: 'd',
      appName: 'a',
    });
    expect(event.eventType).toBe('AiSubagentTurn');
    expect(event.agent_id).toBe('agent-tok-01');
    expect(event.input_tokens).toBe(100);
  });

  it('tags cost_authority=external when companionMode is on (subagent token events are always Claude-Code-transcript-derived)', () => {
    const event = subagentTokenEventToNrEvent(makeSubagentTokenEvent(), {
      developer: 'd',
      appName: 'a',
      companionMode: true,
    });
    expect(event.cost_authority).toBe('external');
  });

  it('does NOT tag cost_authority when companionMode is off', () => {
    const event = subagentTokenEventToNrEvent(makeSubagentTokenEvent(), {
      developer: 'd',
      appName: 'a',
    });
    expect(event).not.toHaveProperty('cost_authority');
  });
});

// ---------------------------------------------------------------------------
// Companion mode — flag threading from NrIngestOptions to emitted events
// ---------------------------------------------------------------------------

describe('NrIngestManager companion mode event tagging', () => {
  it('ingestCodingTask() tags cost_authority=external when companionMode is true', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ companionMode: true }));
    manager.ingestCodingTask(
      makeTask({ toolCalls: [makeRecord({ platform: 'claude-code' } as Partial<ToolCallRecord>)] }),
    );
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const taskEvent = sentEvents.find((e) => e.eventType === 'AiCodingTask');
    expect(taskEvent!.cost_authority).toBe('external');
  });

  it('ingestCodingTask() does not tag cost_authority when companionMode is false', async () => {
    const manager = new NrIngestManager(makeIngestOptions());
    manager.ingestCodingTask(
      makeTask({ toolCalls: [makeRecord({ platform: 'claude-code' } as Partial<ToolCallRecord>)] }),
    );
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const taskEvent = sentEvents.find((e) => e.eventType === 'AiCodingTask');
    expect(taskEvent).not.toHaveProperty('cost_authority');
  });

  it('ingestSubagentTurn() and ingestWorkflowRun() tag cost_authority when companionMode is true', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ companionMode: true }));
    manager.ingestSubagentTurn({
      workflow_run_id: 'wf_companion_test',
      agent_id: 'agent-companion-01',
      parent_session_id: 'sess-companion-01',
      message_id: 'msg_companion_01',
      turn_uuid: 'turn-companion-01',
      timestamp_ms: Date.now(),
      model: 'claude-sonnet-4',
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      reasoning_tokens: 0,
      usd: 0.001,
      stop_reason: 'end_turn',
      schema_fingerprint: 'fp_companion',
    });
    manager.ingestWorkflowRun(makeWorkflowRun());
    manager.ingestScriptWorkflowRun(makeScriptWorkflowRun());
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const subagentEvent = sentEvents.find((e) => e.eventType === 'AiSubagentTurn');
    const wfEvents = sentEvents.filter((e) => e.eventType === 'AiWorkflowRun');
    expect(subagentEvent!.cost_authority).toBe('external');
    expect(wfEvents.every((e) => e.cost_authority === 'external')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// NrIngestManager — tier construction
// ---------------------------------------------------------------------------

describe('NrIngestManager — tier construction', () => {
  it('synthesizes a single default tier when no tiers option is supplied', () => {
    const manager = new NrIngestManager(makeIngestOptions());

    expect(manager.getTierNames()).toEqual(['default']);
    expect(manager.getPrimaryTierName()).toBe('default');
  });

  it('logs the resolved tiers at construction without credentials', () => {
    new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({
            name: 'personal',
            destination: { type: 'nr', licenseKey: 'lk-secret', accountId: '111' },
          }),
        ],
      }),
    );

    const logged = (stderrSpy.mock.calls as unknown[][]).map((c) => String(c[0])).join('\n');
    expect(logged).toContain('Telemetry tiers resolved');
    expect(logged).toContain('"primaryTier":"personal"');
    expect(logged).toContain('"accountId":"111"');
    expect(logged).not.toContain('lk-secret');
  });

  it('reports write and failure counts for local tiers only', () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-tier-'));
    try {
      const manager = new NrIngestManager(
        makeIngestOptions({
          tiers: [
            makeTier({ name: 'personal' }),
            makeTier({
              name: 'org',
              destination: { type: 'local', path: localDir },
              eventTypes: ['*'],
            }),
          ],
        }),
      );
      manager.ingestToolCall(makeRecord());

      const stats = manager.getLocalTierStats();
      expect(Object.keys(stats)).toEqual(['org']);
      expect(stats.org.writes).toBeGreaterThan(0);
      expect(stats.org.failures).toBe(0);
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('treats an empty tiers array the same as no tiers option', () => {
    const manager = new NrIngestManager(makeIngestOptions({ tiers: [] }));

    expect(manager.getTierNames()).toEqual(['default']);
    expect(manager.getPrimaryTierName()).toBe('default');
  });

  it('builds one scheduler per nr tier and one writer per local tier', () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-tier-'));
    try {
      const manager = new NrIngestManager(
        makeIngestOptions({
          tiers: [
            makeTier(),
            makeTier({
              name: 'team',
              destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
              eventTypes: ['AiCodingTask'],
            }),
            makeTier({
              name: 'org',
              destination: { type: 'local', path: localDir },
              eventTypes: ['AiCodingTask'],
            }),
          ],
        }),
      );

      expect(manager.getTierNames()).toEqual(['personal', 'team', 'org']);
      expect(manager.getPrimaryTierName()).toBe('personal');
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('names the first nr tier as primary even when a local tier is declared first', () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-tier-'));
    try {
      const manager = new NrIngestManager(
        makeIngestOptions({
          tiers: [
            makeTier({
              name: 'org',
              destination: { type: 'local', path: localDir },
              eventTypes: ['AiCodingTask'],
            }),
            makeTier({ name: 'personal' }),
          ],
        }),
      );

      expect(manager.getPrimaryTierName()).toBe('personal');
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('throws when every tier is local (no primary to carry metrics and logs)', () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-tier-'));
    try {
      expect(
        () =>
          new NrIngestManager(
            makeIngestOptions({
              tiers: [
                makeTier({
                  name: 'org',
                  destination: { type: 'local', path: localDir },
                  eventTypes: ['AiCodingTask'],
                }),
              ],
            }),
          ),
      ).toThrow(/at least one nr-type tier/i);
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('throws on a duplicate tier name when constructed directly (bypassing validateTiers())', () => {
    // validateTiers() already rejects duplicate names at config load, but the
    // constructor can be called directly with a hand-built tiers array (as
    // this test file does throughout) — without its own guard, the second
    // tier's scheduler would silently overwrite the first's in `this.schedulers`.
    expect(
      () =>
        new NrIngestManager(
          makeIngestOptions({
            tiers: [
              makeTier({ name: 'personal' }),
              makeTier({
                name: 'personal',
                destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
                eventTypes: ['AiCodingTask'],
              }),
            ],
          }),
        ),
    ).toThrow(/duplicate tier name "personal"/i);
  });

  it('sends metrics only through the primary tier', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier(),
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['AiCodingTask'],
          }),
        ],
      }),
    );

    manager.ingestToolCall(makeRecord());
    manager.start();
    await manager.stop();

    expect(mockSendMetrics).toHaveBeenCalledTimes(1);
    expect((mockSendMetrics.mock.calls[0] as unknown[])[1]).toBe('lk-personal');
  });

  describe('collectorHost per tier', () => {
    const nrTier = (name: string, key: string, collectorHost?: string): ResolvedTier =>
      makeTier({
        name,
        destination: { type: 'nr', licenseKey: key, ...(collectorHost && { collectorHost }) },
        eventTypes: ['*'],
        metrics: true,
      });

    function hostsSentWithKey(mock: typeof mockSendEvents, licenseKey: string): unknown[] {
      return (mock.mock.calls as unknown[][])
        .filter((call) => call[1] === licenseKey)
        .map((call) => (call[2] as { collectorHost?: string | null }).collectorHost);
    }

    it('sends each tier to its own host, a tier without one to the top-level host', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({
          transportOptions: { collectorHost: 'staging' },
          tiers: [
            nrTier('it', 'lk-it', 'us'),
            nrTier('mine', 'lk-mine'),
            nrTier('eu', 'lk-eu', 'eu'),
          ],
        }),
      );

      manager.ingestToolCall(makeRecord());
      manager.start();
      await manager.stop();

      for (const mock of [mockSendEvents, mockSendMetrics]) {
        expect(hostsSentWithKey(mock, 'lk-it')).toEqual(['us']);
        expect(hostsSentWithKey(mock, 'lk-mine')).toEqual(['staging']);
        expect(hostsSentWithKey(mock, 'lk-eu')).toEqual(['eu']);
      }
    });

    it('sends the primary tier audit logs to the primary tier host', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({
          transportOptions: { collectorHost: 'staging' },
          tiers: [nrTier('it', 'lk-it', 'eu'), nrTier('mine', 'lk-mine')],
        }),
      );

      manager.ingestAuditRecord({
        id: 'audit-1',
        timestamp: 1_700_000_000_000,
        sessionId: 's1',
        action: 'HookInstall' as const,
        tool: 'nr_observe_install_hooks',
        detail: 'HookInstall: /home/dev/.claude/settings.json',
        developer: 'dev',
      });
      manager.start();
      await manager.stop();

      expect(mockSendLogs).toHaveBeenCalled();
      for (const call of mockSendLogs.mock.calls as unknown[][]) {
        expect(call[1]).toBe('lk-it');
        expect((call[2] as { collectorHost?: string }).collectorHost).toBe('eu');
      }
    });
  });

  describe('metrics: true on a non-primary tier', () => {
    const teamTier = (overrides?: Partial<ResolvedTier>): ResolvedTier =>
      makeTier({
        name: 'team',
        destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
        eventTypes: ['AiCodingTask'],
        metrics: true,
        ...overrides,
      });

    function metricNamesSentWithKey(licenseKey: string): string[] {
      const names: string[] = [];
      for (const call of mockSendMetrics.mock.calls as unknown[][]) {
        if (call[1] !== licenseKey) continue;
        for (const metric of call[0] as Array<{ name: string }>) names.push(metric.name);
      }
      return names.sort();
    }

    it('sends the same gauges through the primary tier and the opted-in tier, each with its own key', async () => {
      const manager = new NrIngestManager(makeIngestOptions({ tiers: [makeTier(), teamTier()] }));

      manager.ingestToolCall(makeRecord());
      manager.start();
      await manager.stop();

      const primary = metricNamesSentWithKey('lk-personal');
      expect(primary).toContain('ai.tool.call_count');
      expect(metricNamesSentWithKey('lk-team')).toEqual(primary);
    });

    it('leaves a tier without the flag out of the metric stream', async () => {
      const manager = new NrIngestManager(
        makeIngestOptions({ tiers: [makeTier(), teamTier({ metrics: undefined })] }),
      );

      manager.ingestToolCall(makeRecord());
      manager.start();
      await manager.stop();

      expect(metricNamesSentWithKey('lk-team')).toEqual([]);
    });

    it('keeps delivering to the primary tier when the opted-in tier fails', async () => {
      mockSendMetrics.mockImplementation(async (...args: unknown[]) =>
        args[1] === 'lk-team'
          ? { success: false, statusCode: 503, retryCount: 0 }
          : { success: true, statusCode: 200, retryCount: 0 },
      );
      try {
        const manager = new NrIngestManager(makeIngestOptions({ tiers: [makeTier(), teamTier()] }));

        manager.ingestToolCall(makeRecord());
        manager.start();
        await manager.stop();

        expect(metricNamesSentWithKey('lk-personal')).toContain('ai.tool.call_count');
      } finally {
        mockSendMetrics.mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });
      }
    });

    it('keeps delivering to the opted-in tier when the primary tier fails', async () => {
      mockSendMetrics.mockImplementation(async (...args: unknown[]) =>
        args[1] === 'lk-personal'
          ? { success: false, statusCode: 503, retryCount: 0 }
          : { success: true, statusCode: 200, retryCount: 0 },
      );
      try {
        const manager = new NrIngestManager(makeIngestOptions({ tiers: [makeTier(), teamTier()] }));

        manager.ingestToolCall(makeRecord());
        manager.start();
        await manager.stop();

        expect(metricNamesSentWithKey('lk-team')).toContain('ai.tool.call_count');
      } finally {
        mockSendMetrics.mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });
      }
    });

    it('names the tier when a non-retryable metric batch is dropped', async () => {
      mockSendMetrics.mockImplementation(async (...args: unknown[]) =>
        args[1] === 'lk-team'
          ? { success: false, statusCode: 403, retryCount: 0 }
          : { success: true, statusCode: 200, retryCount: 0 },
      );
      try {
        const manager = new NrIngestManager(makeIngestOptions({ tiers: [makeTier(), teamTier()] }));

        manager.ingestToolCall(makeRecord());
        manager.start();
        await manager.stop();

        const logged = (stderrSpy.mock.calls as unknown[][]).map((c) => String(c[0])).join('\n');
        expect(logged).toMatch(/"tier":"team"[^\n]*Dropping non-retryable metric batch/);
      } finally {
        mockSendMetrics.mockResolvedValue({ success: true, statusCode: 200, retryCount: 0 });
      }
    });
  });

  it("sends the primary tier's events with that tier's licenseKey", async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({
            name: 'personal',
            destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '99999' },
          }),
        ],
      }),
    );

    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    expect(mockSendEvents).toHaveBeenCalledTimes(1);
    const call = mockSendEvents.mock.calls[0] as unknown[];
    expect(call[1]).toBe('lk-personal');
  });

  it('starts and stops every tier scheduler', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier(),
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['*'],
          }),
        ],
      }),
    );

    manager.start();
    await expect(manager.stop()).resolves.toBeUndefined();
  });

  it('keeps getEventSendHealth() driven by the primary tier only', async () => {
    mockSendEvents.mockResolvedValueOnce({ success: false, statusCode: 500, retryCount: 0 });
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    expect(manager.getEventSendHealth().consecutiveFailures).toBeGreaterThanOrEqual(1);
  });
});

describe('NrIngestManager — routeEvent fan-out', () => {
  function eventsSentWithKey(licenseKey: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const call of mockSendEvents.mock.calls as unknown[][]) {
      if (call[1] !== licenseKey) continue;
      for (const event of call[0] as Array<Record<string, unknown>>) out.push(event);
    }
    return out;
  }

  it('sends a safe-shared event to both the wildcard tier and a tier naming it', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({ name: 'personal', eventTypes: ['*'] }),
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['AiCodingTask'],
          }),
        ],
      }),
    );

    manager.ingestCodingTask(makeTask());
    manager.start();
    await manager.stop();

    expect(eventsSentWithKey('lk-personal').map((e) => e.eventType)).toEqual(['AiCodingTask']);
    expect(eventsSentWithKey('lk-team').map((e) => e.eventType)).toEqual(['AiCodingTask']);
  });

  it('withholds a personal-only event from a tier that does not name it', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({ name: 'personal', eventTypes: ['*'] }),
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['AiCodingTask'],
          }),
        ],
      }),
    );

    manager.ingestToolCall(
      makeRecord({ toolName: 'Bash', command: 'rm -rf /tmp/x' } as Partial<ToolCallRecord>),
    );
    manager.start();
    await manager.stop();

    const personalTypes = eventsSentWithKey('lk-personal').map((e) => e.eventType);
    expect(personalTypes).toContain('AiToolCall');
    expect(personalTypes).toContain('AiAuditEvent');
    expect(eventsSentWithKey('lk-team')).toEqual([]);
  });

  it('routes every ingest method through the router (no event bypasses tier selection)', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            // Deliberately narrow: nothing this test emits is listed, so a
            // call site still writing straight to the primary scheduler
            // would leak here.
            eventTypes: ['AiRetryAlert'],
          }),
        ],
      }),
    );

    manager.ingestProxyRequest(makeProxyRequestRecord());
    manager.ingestToolCall(makeRecord());
    manager.ingestCodingTask(makeTask());
    manager.ingestWorkflowRun({
      workflow_run_id: 'toolu_wf1',
      session_id: 'sess-001',
      started_at: 1_700_000_000_000,
      duration_ms: 1000,
      tool_call_count: 2,
      child_agent_count: 0,
      status: 'completed',
    } as WorkflowRunMetrics);
    manager.ingestObservabilityHealth({
      timestamp: 1_700_000_000_000,
      watcher: 'workflow',
      files_watched: 1,
      lines_read: 10,
      bytes_read: 100,
      parse_errors: 0,
      schema_drifts: 0,
      last_error: null,
    } as ObservabilityHealthMetrics);
    manager.ingestAntiPattern(makePattern(), { taskId: 'task-001' });
    manager.ingestTurnCost(makeClosedTurn());
    manager.ingestContextSnapshot(makeContextSnapshot(), [makeToolContribution()]);
    manager.ingestBudgetWarning({
      timestamp: 1_700_000_000_000,
      period: 'session',
      thresholdPct: 80,
      spentUsd: 8,
      budgetUsd: 10,
    });

    manager.start();
    await manager.stop();

    // Only AiRetryAlert is routed to this tier, and none was emitted.
    expect(eventsSentWithKey('lk-team')).toEqual([]);
    // The retry-alert path itself still reaches the tier.
    mockSendEvents.mockClear();

    const manager2 = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['AiRetryAlert'],
          }),
        ],
      }),
    );
    manager2.ingestRetryAlert(makeThrashingAlert());
    manager2.start();
    await manager2.stop();
    expect(eventsSentWithKey('lk-team').map((e) => e.eventType)).toEqual(['AiRetryAlert']);
  });

  it('writes routed events to a local tier as JSONL', async () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-local-tier-'));
    try {
      const manager = new NrIngestManager(
        makeIngestOptions({
          tiers: [
            makeTier({ name: 'personal', eventTypes: ['*'] }),
            makeTier({
              name: 'org',
              destination: { type: 'local', path: localDir },
              eventTypes: ['AiCodingTask'],
            }),
          ],
        }),
      );

      manager.ingestCodingTask(makeTask({ taskId: 'task-local-1' }));
      manager.ingestToolCall(makeRecord());
      manager.start();
      await manager.stop();

      const filePath = resolve(localDir, 'events-2023-11-14.jsonl');
      const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(1);
      const written = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(written.eventType).toBe('AiCodingTask');
      expect(written.task_id).toBe('task-local-1');
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('still sends everything to the single default tier when no tiers are configured', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName: 'Edit' }));
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.map((e) => e.eventType).sort()).toEqual(['AiAuditEvent', 'AiToolCall']);
  });

  it('drops an event whose type matches no tier without throwing', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        tiers: [
          makeTier({
            name: 'team',
            destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
            eventTypes: ['AiCodingTask'],
          }),
        ],
      }),
    );

    expect(() =>
      manager.ingestBudgetWarning({
        timestamp: 1_700_000_000_000,
        period: 'daily',
        thresholdPct: 50,
        spentUsd: 5,
        budgetUsd: 10,
      }),
    ).not.toThrow();

    manager.start();
    await manager.stop();
    expect(eventsSentWithKey('lk-team')).toEqual([]);
  });
});

describe('NrIngestManager instrumentation attributes', () => {
  function sentEventsOfType(eventType: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const call of mockSendEvents.mock.calls as unknown[][]) {
      for (const event of call[0] as Array<Record<string, unknown>>) {
        if (event.eventType === eventType) out.push(event);
      }
    }
    return out;
  }

  it('stamps the three instrumentation attributes on NR and local tier copies alike', async () => {
    const localDir = mkdtempSync(resolve(tmpdir(), 'nr-ingest-instr-'));
    try {
      const manager = new NrIngestManager(
        makeIngestOptions({
          tiers: [
            makeTier({ name: 'personal', eventTypes: ['*'] }),
            makeTier({
              name: 'org',
              destination: { type: 'local', path: localDir },
              eventTypes: ['AiCodingTask'],
            }),
          ],
        }),
      );

      manager.ingestCodingTask(makeTask({ taskId: 'task-instr-1' }));
      manager.start();
      await manager.stop();

      const [nrEvent] = sentEventsOfType('AiCodingTask');
      expect(nrEvent).toMatchObject({
        'instrumentation.provider': 'preflight',
        'instrumentation.name': 'preflight',
        'instrumentation.version': VERSION,
      });

      const filePath = resolve(localDir, 'events-2023-11-14.jsonl');
      const [line] = readFileSync(filePath, 'utf-8').trim().split('\n');
      const localEvent = JSON.parse(line) as Record<string, unknown>;
      expect(localEvent).toMatchObject({
        'instrumentation.provider': 'preflight',
        'instrumentation.name': 'preflight',
        'instrumentation.version': VERSION,
      });
      // Both tiers received the same stamped copy, so the payloads match.
      expect(localEvent).toEqual(nrEvent);
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }
  });
});

describe('AiTurnCost coverage of token reports', () => {
  const attrs = { developer: 'dev', appName: 'app' };
  const tokens = (timestamp: number) => ({
    mode: 'token' as const,
    timestamp,
    inputTokens: 10_000,
    outputTokens: 2_000,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    model: 'claude-sonnet-4-20250514',
    sessionId: 'sess-1',
  });
  const read = (timestamp: number): ToolCallRecord => ({
    id: `r${timestamp}`,
    sessionId: 'sess-1',
    toolName: 'Read',
    toolUseId: `tu${timestamp}`,
    timestamp,
    durationMs: 100,
    success: true,
    platform: 'github-copilot',
  });

  it('every token report lands in AiTurnCost exactly once, and local tool totals are unchanged', () => {
    const attributor = new TurnCostAttributor();
    const rows: ReturnType<typeof turnCostToNrEvents> = [];
    const report = (timestamp: number) => {
      rows.push(...turnCostToNrEvents(attributor.recordTokenEvent(tokens(timestamp)), attrs));
    };

    report(1_000);
    attributor.recordToolCall(read(2_000));
    report(1_500);
    report(3_000);
    report(5_000);

    const readRow = rows.find((r) => r.tool === 'Read')!;
    const perReport = readRow.turn_cost_usd as number;
    const responseRows = rows.filter((r) => !('tool' in r));

    expect(rows).toHaveLength(4);
    expect(responseRows).toHaveLength(3);
    expect(rows.reduce((sum, r) => sum + (r.cost_usd as number), 0)).toBeCloseTo(4 * perReport, 10);
    for (const row of responseRows) {
      expect(row).toMatchObject({
        eventType: 'AiTurnCost',
        cost_usd: perReport,
        turn_cost_usd: perReport,
        input_tokens: 10_000,
        output_tokens: 2_000,
        turn_tool_call_count: 0,
        session_id: 'sess-1',
      });
      expect(row).not.toHaveProperty('tool_use_id');
    }
    expect(responseRows.map((r) => r.platform)).toEqual([
      'claude-code',
      'github-copilot',
      'github-copilot',
    ]);

    const metrics = attributor.getMetrics();
    expect(metrics.totalAttributedCost).toBeCloseTo(perReport, 10);
    expect(metrics.turns).toHaveLength(1);
    expect(metrics.costByToolType.Read.totalCost).toBeCloseTo(perReport, 10);
  });

  it('stamps a text-only skill run response row with its skill, and a later one with none', () => {
    const attributor = new TurnCostAttributor();
    const run = { name: 'review', source: 'slash' as const, runId: 'run-1' };

    const [inRun] = turnCostToNrEvents(attributor.recordTokenEvent(tokens(1_000), run), attrs);
    const [afterRun] = turnCostToNrEvents(attributor.recordTokenEvent(tokens(2_000), null), attrs);

    expect(inRun).toMatchObject({
      skill_name: 'review',
      skill_source: 'slash',
      skill_run_id: 'run-1',
    });
    expect(afterRun).not.toHaveProperty('skill_name');
    expect(afterRun).not.toHaveProperty('skill_run_id');
  });

  it('tags a Claude Code response row cost_authority=external in companion mode before any tool call', () => {
    const attributor = new TurnCostAttributor();
    const turn = attributor.recordTokenEvent({ ...tokens(1_000), platform: 'claude-code' });

    const [row] = turnCostToNrEvents(turn, { ...attrs, companionMode: true });

    expect(row).toMatchObject({ platform: 'claude-code', cost_authority: 'external' });
  });
});

describe('skillRunToNrEvent()', () => {
  const runAttrs = { timestamp: 1_700_000_000_000, developer: 'dev1', appName: 'my-app' };

  it('emits a slash run with the run attributes and no parent run id', () => {
    const event = skillRunToNrEvent(
      { name: 'simplify', source: 'slash', runId: 'run-1' },
      runAttrs,
    );

    expect(event).toStrictEqual({
      eventType: 'AiSkillRun',
      event_version: 1,
      timestamp: 1_700_000_000_000,
      skill_name: 'simplify',
      skill_source: 'slash',
      skill_run_id: 'run-1',
      developer: 'dev1',
      app_name: 'my-app',
      platform: 'claude-code',
    });
  });

  it('carries the parent run id, session and team attribution when set', () => {
    const event = skillRunToNrEvent(
      { name: 'unslop', source: 'tool', runId: 'run-2', parentRunId: 'run-1' },
      {
        ...runAttrs,
        sessionId: 'sess-1',
        platform: 'copilot',
        teamId: 'team-a',
        projectId: 'proj-b',
        orgId: 'org-c',
      },
    );

    expect(event).toStrictEqual({
      eventType: 'AiSkillRun',
      event_version: 1,
      timestamp: 1_700_000_000_000,
      skill_name: 'unslop',
      skill_source: 'tool',
      skill_run_id: 'run-2',
      skill_parent_run_id: 'run-1',
      developer: 'dev1',
      app_name: 'my-app',
      platform: 'copilot',
      session_id: 'sess-1',
      team_id: 'team-a',
      project_id: 'proj-b',
      org_id: 'org-c',
    });
  });

  it('redacts secrets in skill_name', () => {
    // Same long-token shape the skill_name redaction test above uses.
    const secret = 'sk-test-deadbeef0123456789abcdef0123456789';
    const event = skillRunToNrEvent(
      { name: `api-key-${secret}`, source: 'slash', runId: 'run-3' },
      runAttrs,
    );

    expect(event.skill_name as string).not.toContain(secret);
    expect(event.skill_name as string).toContain('[REDACTED]');
  });
});

describe('NrIngestManager.ingestSkillRun()', () => {
  it('routes one AiSkillRun event for the run with the manager attribution', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestSkillRun(
      { name: 'lint', source: 'slash', runId: 'run-9' },
      { timestamp: 1_700_000_000_500, sessionId: 'sess-9' },
    );

    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    const skillEvents = sentEvents.filter((e) => e.eventType === 'AiSkillRun');
    expect(skillEvents).toHaveLength(1);
    expect(skillEvents[0]).toMatchObject({
      eventType: 'AiSkillRun',
      event_version: 1,
      timestamp: 1_700_000_000_500,
      skill_name: 'lint',
      skill_source: 'slash',
      skill_run_id: 'run-9',
      session_id: 'sess-9',
      developer: 'test-dev',
      app_name: 'test-app',
      platform: 'claude-code',
    });
  });

  it('falls back to the manager session when the run has no session', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId: 'trace-1' }));

    manager.ingestSkillRun(
      { name: 'lint', source: 'tool', runId: 'run-10' },
      { timestamp: 1_700_000_000_600, sessionId: null },
    );

    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.find((e) => e.eventType === 'AiSkillRun')).toMatchObject({
      skill_run_id: 'run-10',
      session_id: 'trace-1',
    });
  });
});

const CLOSED_RUN: ClosedSkillRun = {
  stamp: { name: 'review', source: 'slash', runId: 'run-1' },
  sessionId: 'sess-1',
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_002_500,
  toolCallCount: 3,
  pricedCallCount: 2,
  errorCount: 1,
  retryAlertCount: 2,
  antiPatternCount: 3,
  costUsd: 0.25,
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 30,
  cacheCreationTokens: 4,
};

describe('AiWorkUnit', () => {
  const run = CLOSED_RUN;

  it('emits an unstamped main-agent run as claude-code, untagged, with no parent session', () => {
    const event = workUnitToNrEvent(run, {
      developer: 'dev1',
      appName: 'my-app',
      sessionId: 'sess-1',
      teamId: 'team-a',
      companionMode: true,
    });

    expect(event).toStrictEqual({
      eventType: 'AiWorkUnit',
      event_version: 1,
      timestamp: 1_700_000_002_500,
      unit_kind: 'skill_run',
      skill_name: 'review',
      skill_source: 'slash',
      skill_run_id: 'run-1',
      started_at: 1_700_000_000_000,
      duration_ms: 2_500,
      cost_usd: 0.25,
      input_tokens: 1_000,
      output_tokens: 200,
      cache_read_tokens: 30,
      cache_creation_tokens: 4,
      tool_call_count: 3,
      priced_call_count: 2,
      developer: 'dev1',
      app_name: 'my-app',
      platform: 'claude-code',
      session_id: 'sess-1',
      team_id: 'team-a',
    });
  });

  it('routes a subagent run with no session under the manager session', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId: 'trace-1' }));
    manager.ingestWorkUnit({ ...run, sessionId: null, agentId: 'agent-9' });
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.filter((e) => e.eventType === 'AiWorkUnit')).toMatchObject([
      {
        skill_run_id: 'run-1',
        session_id: 'trace-1',
        parent_session_id: 'trace-1',
        agent_id: 'agent-9',
        developer: 'test-dev',
      },
    ]);
  });
});

describe('AiSkillRunSummary', () => {
  const run = CLOSED_RUN;
  const outcome = {
    outcome: 'partial',
    outcomeSource: 'inferred',
    inferredOutcome: 'partial',
  } as const;

  it('carries how the run went and none of its cost, tokens or duration', () => {
    const event = skillRunSummaryToNrEvent(run, outcome, {
      developer: 'dev1',
      appName: 'my-app',
      sessionId: 'sess-1',
      teamId: 'team-a',
    });

    expect(event).toStrictEqual({
      eventType: 'AiSkillRunSummary',
      event_version: 1,
      timestamp: 1_700_000_002_500,
      skill_name: 'review',
      skill_source: 'slash',
      skill_run_id: 'run-1',
      started_at: 1_700_000_000_000,
      tool_call_count: 3,
      error_count: 1,
      retry_alert_count: 2,
      anti_pattern_count: 3,
      outcome: 'partial',
      outcome_source: 'inferred',
      inferred_outcome: 'partial',
      developer: 'dev1',
      app_name: 'my-app',
      platform: 'claude-code',
      session_id: 'sess-1',
      team_id: 'team-a',
    });
  });

  it('carries the skill file identity when the run has one', () => {
    const event = skillRunSummaryToNrEvent(
      { ...run, identity: { hash: 'abc123def456', origin: 'plugin', owner: 'Jesse Vincent' } },
      outcome,
      { developer: 'dev1', appName: 'my-app' },
    );

    expect(event).toMatchObject({
      skill_hash: 'abc123def456',
      skill_origin: 'plugin',
      skill_owner: 'Jesse Vincent',
    });
  });

  it('leaves identity attributes off when the skill file was not found', () => {
    const event = skillRunSummaryToNrEvent({ ...run, identity: { origin: 'plugin' } }, outcome, {
      developer: 'dev1',
      appName: 'my-app',
    });

    expect(event.skill_origin).toBe('plugin');
    expect(event).not.toHaveProperty('skill_hash');
    expect(event).not.toHaveProperty('skill_owner');
    expect(
      skillRunSummaryToNrEvent(run, outcome, { developer: 'd', appName: 'a' }),
    ).not.toHaveProperty('skill_origin');
  });

  it('carries a reported outcome and its reason beside the inferred one', () => {
    const event = skillRunSummaryToNrEvent(
      run,
      {
        outcome: 'succeeded',
        outcomeSource: 'reported',
        inferredOutcome: 'partial',
        reason: 'other',
      },
      { developer: 'dev1', appName: 'my-app' },
    );
    expect(event).toMatchObject({
      outcome: 'succeeded',
      outcome_source: 'reported',
      inferred_outcome: 'partial',
      outcome_reason: 'other',
    });
  });

  it('puts the notes on their own event, redacted, and keeps them off the summary', () => {
    const note = skillRunNoteToNrEvent(
      { skillRunId: 'run-1', notes: 'used key AKIAIOSFODNN7EXAMPLE', timestamp: 5 },
      { developer: 'dev1', appName: 'my-app', sessionId: 'sess-1' },
    );
    expect(note).toMatchObject({
      eventType: 'AiSkillRunNote',
      skill_run_id: 'run-1',
      session_id: 'sess-1',
    });
    expect(String(note.notes)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(
      skillRunSummaryToNrEvent(run, outcome, { developer: 'dev1', appName: 'my-app' }),
    ).not.toHaveProperty('notes');
  });

  it('joins the AiWorkUnit row of the same run on the skill attributes', () => {
    const attrs = { developer: 'dev1', appName: 'my-app', sessionId: 'sess-1' };
    const summary = skillRunSummaryToNrEvent(run, outcome, attrs);
    const unit = workUnitToNrEvent(run, attrs);

    for (const key of ['skill_name', 'skill_source', 'skill_run_id', 'started_at', 'timestamp']) {
      expect(summary[key]).toBe(unit[key]);
    }
  });

  it('routes a run with no session under the manager session, next to its AiWorkUnit', async () => {
    const manager = new NrIngestManager(makeIngestOptions({ sessionTraceId: 'trace-1' }));
    manager.ingestSkillRunSummary({ ...run, sessionId: null, agentId: 'agent-9' }, outcome);
    manager.start();
    await manager.stop();

    const sentEvents = (mockSendEvents.mock.calls[0] as unknown[])[0] as Array<
      Record<string, unknown>
    >;
    expect(sentEvents.filter((e) => e.eventType === 'AiSkillRunSummary')).toMatchObject([
      {
        skill_run_id: 'run-1',
        session_id: 'trace-1',
        parent_session_id: 'trace-1',
        agent_id: 'agent-9',
        developer: 'test-dev',
        error_count: 1,
      },
    ]);
  });
});

describe('NrIngestManager redacts every string it sends', () => {
  const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const withSecret = `before ${SECRET} after`;

  function sentEventStrings(): string[] {
    return mockSendEvents.mock.calls.flatMap((call) =>
      ((call as unknown[])[0] as Array<Record<string, unknown>>).flatMap((event) =>
        Object.values(event).filter((v): v is string => typeof v === 'string'),
      ),
    );
  }

  function sentMetricAttributeStrings(): string[] {
    return mockSendMetrics.mock.calls.flatMap((call) =>
      ((call as unknown[])[0] as Array<{ attributes?: Record<string, unknown> }>).flatMap((m) =>
        Object.values(m.attributes ?? {}).filter((v): v is string => typeof v === 'string'),
      ),
    );
  }

  it('redacts a proxied tool call, its server and its error type on the events', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(
      makeProxyRecord({
        toolName: withSecret,
        serverName: withSecret,
        errorType: withSecret,
      } as Partial<ProxyToolCallRecord>),
    );
    manager.start();
    await manager.stop();

    expect(sentEventStrings().filter((v) => v.includes(SECRET))).toEqual([]);
  });

  it('redacts the agent type, model and stop reason of a subagent turn on the events', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestSubagentTurn({
      workflow_run_id: 'wf-1',
      agent_id: 'agent-1',
      parent_session_id: 'sess-1',
      message_id: 'msg-1',
      turn_uuid: 'turn-1',
      timestamp: 1_700_000_000_000,
      model: withSecret,
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      reasoning_tokens: 0,
      usd: 0.01,
      stop_reason: withSecret,
      schema_fingerprint: 'fp',
      agent_type: withSecret,
    } as unknown as SubagentTurnMetrics);
    manager.start();
    await manager.stop();

    expect(sentEventStrings().filter((v) => v.includes(SECRET))).toEqual([]);
  });

  it('redacts the tool name on the metrics', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName: withSecret }));
    manager.start();
    await manager.stop();

    expect(sentMetricAttributeStrings().filter((v) => v.includes(SECRET))).toEqual([]);
  });

  it('redacts the model on the cost gauges', async () => {
    const sessionTracker = new SessionTracker('model-secret-session');
    const costTracker = new CostTracker(sessionTracker);
    costTracker.recordTokenUsage(makeUsage(), withSecret);
    const manager = new NrIngestManager(makeIngestOptions({ sessionTracker, costTracker }));

    manager.start();
    await manager.stop();

    expect(sentMetricAttributeStrings().filter((v) => v.includes(SECRET))).toEqual([]);
  });

  it.each([
    'vercel_get_deployment_build_logs',
    'heroku_list_ai_available_models',
    'mcp__task-master-ai__get_next_task',
  ])('keeps the tool name %s whole on the event and the metrics', async (toolName) => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName }));
    manager.start();
    await manager.stop();

    expect(sentEventStrings()).toContain(toolName);
    expect(sentMetricAttributeStrings()).toContain(toolName);
  });

  it.each(['secret:scan', '1password:secret-fetcher'])(
    'keeps the agent type %s whole',
    async (agentType) => {
      const manager = new NrIngestManager(makeIngestOptions());

      manager.ingestToolCall(makeRecord({ agentType } as Partial<ToolCallRecord>));
      manager.start();
      await manager.stop();

      expect(sentEventStrings()).toContain(agentType);
    },
  );

  it('keeps a project id and a repo url whole', async () => {
    const manager = new NrIngestManager(
      makeIngestOptions({
        projectId: 'acme/highs_and_lows_dashboard_service',
        repoUrl: 'https://github.com/acme/highs_and_lows_dashboard_service.git',
      }),
    );

    manager.ingestToolCall(makeRecord());
    manager.start();
    await manager.stop();

    expect(sentEventStrings()).toContain('acme/highs_and_lows_dashboard_service');
    expect(sentEventStrings()).toContain(
      'https://github.com/acme/highs_and_lows_dashboard_service.git',
    );
  });

  it('keeps a name that contains sk- inside a word whole on the metrics', async () => {
    const manager = new NrIngestManager(makeIngestOptions());

    manager.ingestToolCall(makeRecord({ toolName: 'mcp__risk-engine__score_transaction_batch' }));
    manager.start();
    await manager.stop();

    expect(sentMetricAttributeStrings()).toContain('mcp__risk-engine__score_transaction_batch');
  });
});
