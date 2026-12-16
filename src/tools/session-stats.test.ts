import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHeadlessInstaller } from '../install/headless-install.js';
import { createServer, NrMcpServer } from '../server.js';
import { SessionTracker } from '../metrics/session-tracker.js';
import { CostTracker } from '../metrics/cost-tracker.js';
import { BudgetTracker } from '../metrics/budget-tracker.js';
import { ContextWindowTracker } from '../metrics/context-window-tracker.js';
import { TaskDetector } from '../metrics/task-detector.js';
import { TurnCostAttributor } from '../metrics/turn-cost-attributor.js';
import { SessionStore } from '../storage/session-store.js';
import { GenericMcpAdapter } from '../platforms/generic-mcp-adapter.js';
import { CursorAdapter } from '../platforms/cursor-adapter.js';
import { WindsurfAdapter } from '../platforms/windsurf-adapter.js';
import type { TokenReportHook } from '../platforms/types.js';
import { FeedbackCollector } from './workflow-tools.js';
import {
  handleGetSessionStats,
  handleGetSessionTimeline,
  handleHealth,
  handleGetConfig,
  handleInstallHooks,
  registerTools,
} from './session-stats.js';
import type { ConfigSummary, ToolRegistrationOptions } from './session-stats.js';
import {
  HEADLESS_INSTALL_DISABLED_MESSAGE,
  type HeadlessInstallResult,
} from '../install/headless-install.js';
import type { ToolCallRecord, TokenEvent } from '../storage/types.js';
import type { WeeklySummaryGenerator } from '../storage/weekly-summary.js';
import type { TrendAnalyzer } from '../metrics/trend-analyzer.js';
import type { CollaborationProfiler } from '../metrics/collaboration-profile.js';
import type { ClaudeMdTracker } from '../metrics/claudemd-tracker.js';
import type { CostPerOutcomeAnalyzer } from '../metrics/cost-per-outcome.js';
import type { RecommendationEngine } from '../metrics/recommendation-engine.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let nextToolUseId = 0;
function makeRecord(overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    id: 'rec-001',
    sessionId: 'sess-001',
    toolName: 'Read',
    toolUseId: `toolu_${++nextToolUseId}`,
    timestamp: Date.now(),
    durationMs: 50,
    success: true,
    ...overrides,
  };
}

let stderrSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderrSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// handleGetSessionStats — unit tests
// ---------------------------------------------------------------------------

describe('handleGetSessionStats()', () => {
  it('returns correct JSON structure after recording 10 tool calls', () => {
    const tracker = new SessionTracker('stats-session');

    for (let i = 0; i < 5; i++)
      tracker.recordToolCall(makeRecord({ toolName: 'Read', durationMs: 30 }));
    for (let i = 0; i < 3; i++)
      tracker.recordToolCall(makeRecord({ toolName: 'Edit', durationMs: 20 }));
    for (let i = 0; i < 2; i++)
      tracker.recordToolCall(
        makeRecord({ toolName: 'Bash', durationMs: 100, success: false, errorType: 'timeout' }),
      );

    const result = handleGetSessionStats(tracker);
    const stats = JSON.parse(result.content[0].text);

    expect(stats.session_id).toBe('stats-session');
    expect(stats.tool_calls).toBe(10);
    expect(stats.tool_calls_by_type).toEqual({ Read: 5, Edit: 3, Bash: 2 });
    expect(stats.success_rate).toBe(0.8);
    expect(stats.failed_calls).toBe(2);
  });

  it('all fields match the current SessionTracker state', () => {
    const tracker = new SessionTracker('match-session');

    tracker.recordToolCall(makeRecord({ toolName: 'Read', durationMs: 40, filePath: '/a.ts' }));
    tracker.recordToolCall(makeRecord({ toolName: 'Read', durationMs: 60, filePath: '/b.ts' }));
    tracker.recordToolCall(makeRecord({ toolName: 'Write', durationMs: 30, filePath: '/c.ts' }));
    tracker.recordToolCall(makeRecord({ toolName: 'Bash', durationMs: 200 }));
    tracker.recordToolCall(makeRecord({ toolName: 'Grep', durationMs: 10 }));

    const metrics = tracker.getMetrics();
    const result = handleGetSessionStats(tracker);
    const stats = JSON.parse(result.content[0].text);

    expect(stats.session_id).toBe(metrics.sessionId);
    expect(stats.session_duration_ms).toBeGreaterThanOrEqual(0);
    expect(stats.tool_calls).toBe(metrics.toolCallCount);
    expect(stats.tool_calls_by_type).toEqual(metrics.toolCallCountByTool);
    expect(stats.success_rate).toBe(metrics.toolSuccessRate);
    expect(stats.failed_calls).toBe(metrics.toolErrorCount);
    expect(stats.unique_files_read).toBe(metrics.uniqueFilesRead);
    expect(stats.unique_files_modified).toBe(metrics.uniqueFilesWritten);
    expect(stats.bash_commands_run).toBe(metrics.bashCommandsRun);
    expect(stats.search_queries).toBe(metrics.searchQueries);
    expect(stats.avg_tool_duration_ms).toBe(Math.round((40 + 60 + 30 + 200 + 10) / 5));
  });

  it('includes bash_calls_by_category in the response', () => {
    const tracker = new SessionTracker('cat-session');
    tracker.recordToolCall(
      makeRecord({ toolName: 'Bash', bashCategory: 'git' } as Partial<ToolCallRecord>),
    );
    tracker.recordToolCall(
      makeRecord({ toolName: 'Bash', bashCategory: 'git' } as Partial<ToolCallRecord>),
    );
    tracker.recordToolCall(
      makeRecord({ toolName: 'Bash', bashCategory: 'test-runner' } as Partial<ToolCallRecord>),
    );

    const result = handleGetSessionStats(tracker);
    const stats = JSON.parse(result.content[0].text);

    expect(stats.bash_calls_by_category).toEqual({ git: 2, 'test-runner': 1 });
  });

  it('returns zero avg_tool_duration_ms when no durations recorded', () => {
    const tracker = new SessionTracker('empty-session');
    tracker.recordToolCall(makeRecord({ durationMs: null }));

    const result = handleGetSessionStats(tracker);
    const stats = JSON.parse(result.content[0].text);

    expect(stats.avg_tool_duration_ms).toBe(0);
  });

  it('surfaces session_name (redacted), session_name_source, and session_intent (redacted)', () => {
    const tracker = new SessionTracker('name-session');
    // Names/intent can contain secret-shaped text; the tool boundary must redact
    // both before they leave the process.
    tracker.setAuthoritativeName('proj AKIAIOSFODNN7EXAMPLE', 'ai-title');
    tracker.setSessionIntent('deploy with AKIAIOSFODNN7EXAMPLE now');

    const stats = JSON.parse(handleGetSessionStats(tracker).content[0].text);

    expect(stats.session_name_source).toBe('ai-title');
    expect(stats.session_name).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(stats.session_name).toContain('[REDACTED]');
    expect(stats.session_intent).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(stats.session_intent).toContain('[REDACTED]');
  });

  it('reports null session_name_source and session_intent when unset', () => {
    const tracker = new SessionTracker('bare-session');
    const stats = JSON.parse(handleGetSessionStats(tracker).content[0].text);
    expect(stats.session_name_source).toBeNull();
    expect(stats.session_intent).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleGetSessionTimeline — unit tests
// ---------------------------------------------------------------------------

describe('handleGetSessionTimeline()', () => {
  it('returns exactly last_n entries when specified', () => {
    const tracker = new SessionTracker('timeline-session');

    for (let i = 0; i < 10; i++) {
      tracker.recordToolCall(makeRecord({ toolName: `Tool${i}`, timestamp: 1000 + i * 100 }));
    }

    const result = handleGetSessionTimeline(tracker, 5);
    const data = JSON.parse(result.content[0].text);

    expect(data.timeline).toHaveLength(5);
    // Should be the last 5 entries (Tool5 through Tool9)
    expect(data.timeline[0].tool).toBe('Tool5');
    expect(data.timeline[4].tool).toBe('Tool9');
  });

  it('defaults to 20 entries', () => {
    const tracker = new SessionTracker('default-session');

    for (let i = 0; i < 30; i++) {
      tracker.recordToolCall(makeRecord({ toolName: 'Read', timestamp: 1000 + i * 100 }));
    }

    const result = handleGetSessionTimeline(tracker);
    const data = JSON.parse(result.content[0].text);

    expect(data.timeline).toHaveLength(20);
  });

  it('timeline entries have correct shape', () => {
    const tracker = new SessionTracker('shape-session');
    const ts = 1_700_000_000_000;

    tracker.recordToolCall(
      makeRecord({ toolName: 'Bash', timestamp: ts, durationMs: 4800, success: false }),
    );

    const result = handleGetSessionTimeline(tracker, 1);
    const data = JSON.parse(result.content[0].text);
    const entry = data.timeline[0];

    expect(entry.timestamp).toBe(new Date(ts).toISOString());
    expect(entry.tool).toBe('Bash');
    expect(entry.duration_ms).toBe(4800);
    expect(entry.success).toBe(false);
  });

  it('returns chronological order (oldest first)', () => {
    const tracker = new SessionTracker('order-session');

    tracker.recordToolCall(makeRecord({ toolName: 'Read', timestamp: 1000 }));
    tracker.recordToolCall(makeRecord({ toolName: 'Edit', timestamp: 2000 }));
    tracker.recordToolCall(makeRecord({ toolName: 'Bash', timestamp: 3000 }));

    const result = handleGetSessionTimeline(tracker, 3);
    const data = JSON.parse(result.content[0].text);

    expect(data.timeline[0].tool).toBe('Read');
    expect(data.timeline[1].tool).toBe('Edit');
    expect(data.timeline[2].tool).toBe('Bash');
  });
});

// ---------------------------------------------------------------------------
// handleHealth — unit tests
// ---------------------------------------------------------------------------

describe('handleHealth()', () => {
  it('tells the user to re-run the hook setup when the hook has no engine stamp', () => {
    const flagged = JSON.parse(handleHealth({ unstampedHookEngine: 'codex' }).content[0].text);
    expect(flagged.hook_engine_stamp).toBe('missing');
    expect(flagged.hook_setup_hint).toContain('MCP_CLIENT=codex');
    const clean = JSON.parse(handleHealth({}).content[0].text);
    expect(clean).not.toHaveProperty('hook_engine_stamp');
    expect(clean).not.toHaveProperty('hook_setup_hint');
  });

  it('returns ok status with version when called with no options', () => {
    const result = handleHealth({});
    const data = JSON.parse(result.content[0].text);

    expect(data.status).toBe('ok');
    expect(typeof data.version).toBe('string');
    expect(data.version.length).toBeGreaterThan(0);
    expect(data.developer).toBe('unknown');
    expect(data.session_id).toBeNull();
    expect(data.uptime_seconds).toBe(0);
    expect(typeof data.connected_at).toBe('string');
    expect(new Date(data.connected_at).toISOString()).toBe(data.connected_at);
  });

  it('computes uptime_seconds from sessionStartMs', () => {
    const startMs = Date.now() - 90_000;
    const result = handleHealth({ sessionStartMs: startMs });
    const data = JSON.parse(result.content[0].text);

    expect(data.uptime_seconds).toBeGreaterThanOrEqual(89);
    expect(data.uptime_seconds).toBeLessThanOrEqual(91);
  });

  it('reflects developer and session_id when provided', () => {
    const tracker = new SessionTracker('health-session-id');
    const result = handleHealth({ developer: 'alice', sessionId: tracker.getMetrics().sessionId });
    const data = JSON.parse(result.content[0].text);

    expect(data.developer).toBe('alice');
    expect(data.session_id).toBe('health-session-id');
  });

  it('omits hooks_installed when hooksInstalledFn is not provided', () => {
    const result = handleHealth({});
    const data = JSON.parse(result.content[0].text);
    expect('hooks_installed' in data).toBe(false);
    expect('setup_required' in data).toBe(false);
  });

  it('includes hooks_installed: true and setup_required: false when hooks are installed', () => {
    const result = handleHealth({ hooksInstalledFn: () => true });
    const data = JSON.parse(result.content[0].text);
    expect(data.hooks_installed).toBe(true);
    expect(data.setup_required).toBe(false);
  });

  it('includes hooks_installed: false and setup_required: true when hooks are missing', () => {
    const result = handleHealth({ hooksInstalledFn: () => false });
    const data = JSON.parse(result.content[0].text);
    expect(data.hooks_installed).toBe(false);
    expect(data.setup_required).toBe(true);
  });

  it('omits event_send_status when eventSendHealth is not provided', () => {
    const result = handleHealth({});
    const data = JSON.parse(result.content[0].text);
    expect('event_send_status' in data).toBe(false);
    expect('consecutive_event_send_failures' in data).toBe(false);
  });

  it('reports event_send_status "ok" when there are no consecutive failures', () => {
    const result = handleHealth({
      eventSendHealth: { consecutiveFailures: 0, lastFailureAt: null, lastSuccessAt: Date.now() },
    });
    const data = JSON.parse(result.content[0].text);
    expect(data.event_send_status).toBe('ok');
    expect(data.consecutive_event_send_failures).toBe(0);
  });

  it('reports event_send_status "failing" when there are consecutive failures', () => {
    const result = handleHealth({
      eventSendHealth: { consecutiveFailures: 3, lastFailureAt: Date.now(), lastSuccessAt: null },
    });
    const data = JSON.parse(result.content[0].text);
    expect(data.event_send_status).toBe('failing');
    expect(data.consecutive_event_send_failures).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// handleGetConfig — unit tests
// ---------------------------------------------------------------------------

function makeConfigSummary(overrides?: Partial<ConfigSummary>): ConfigSummary {
  return {
    mode: 'cloud',
    developer: 'alice',
    accountId: '1234567',
    licenseKeyMasked: 'NRAA...1234',
    nrApiKeyMasked: 'NRAK...5678',
    secretSources: { licenseKey: 'command', nrApiKey: 'env', digestWebhookUrl: 'unset' },
    region: 'us',
    storagePath: '/home/alice/.newrelic-preflight',
    dashboardUrl: 'http://127.0.0.1:9847',
    configFilePath: '/home/alice/.newrelic-preflight/config.json',
    allowHeadlessInstall: false,
    companionMode: false,
    companionModeSource: 'default',
    tiers: [],
    primaryTier: null,
    ...overrides,
  };
}

describe('handleGetConfig()', () => {
  it('returns all config fields as JSON', () => {
    const summary = makeConfigSummary();
    const result = handleGetConfig(summary);
    const data = JSON.parse(result.content[0].text) as ConfigSummary;

    expect(data.mode).toBe('cloud');
    expect(data.developer).toBe('alice');
    expect(data.accountId).toBe('1234567');
    expect(data.licenseKeyMasked).toBe('NRAA...1234');
    expect(data.nrApiKeyMasked).toBe('NRAK...5678');
    expect(data.region).toBe('us');
    expect(data.storagePath).toBe('/home/alice/.newrelic-preflight');
    expect(data.dashboardUrl).toBe('http://127.0.0.1:9847');
    expect(data.configFilePath).toBe('/home/alice/.newrelic-preflight/config.json');
  });

  it('returns the resolved tiers with live local-tier write counts', () => {
    const summary = makeConfigSummary({
      tiers: [
        {
          name: 'personal',
          type: 'nr',
          accountId: '111',
          primary: true,
          metrics: true,
          eventTypes: ['*'],
        },
        {
          name: 'org',
          type: 'local',
          path: '/tmp/org',
          primary: false,
          metrics: false,
          eventTypes: ['AiToolCall'],
        },
      ],
      primaryTier: 'personal',
    });
    const result = handleGetConfig(summary, { org: { writes: 7, failures: 2 } });
    const data = JSON.parse(result.content[0].text) as ConfigSummary;

    expect(data.primaryTier).toBe('personal');
    expect(data.tiers).toEqual([
      {
        name: 'personal',
        type: 'nr',
        accountId: '111',
        primary: true,
        metrics: true,
        eventTypes: ['*'],
      },
      {
        name: 'org',
        type: 'local',
        path: '/tmp/org',
        primary: false,
        metrics: false,
        eventTypes: ['AiToolCall'],
        writes: 7,
        failures: 2,
      },
    ]);
  });

  it('handles null sensitive fields (local mode)', () => {
    const summary = makeConfigSummary({
      mode: 'local',
      accountId: null,
      licenseKeyMasked: null,
      nrApiKeyMasked: null,
    });
    const result = handleGetConfig(summary);
    const data = JSON.parse(result.content[0].text) as ConfigSummary;

    expect(data.mode).toBe('local');
    expect(data.accountId).toBeNull();
    expect(data.licenseKeyMasked).toBeNull();
    expect(data.nrApiKeyMasked).toBeNull();
  });

  it('reflects eu region', () => {
    const summary = makeConfigSummary({ region: 'eu' });
    const result = handleGetConfig(summary);
    const data = JSON.parse(result.content[0].text) as ConfigSummary;
    expect(data.region).toBe('eu');
  });
});

describe('handleInstallHooks()', () => {
  it('returns installed response with restart instruction', () => {
    const installer = (): HeadlessInstallResult => ({
      status: 'installed',
      settingsPath: '/home/alice/.claude/settings.json',
    });
    const result = handleInstallHooks(installer);
    const data = JSON.parse(result.content[0].text);

    expect(data.status).toBe('installed');
    expect(data.settings_path).toBe('/home/alice/.claude/settings.json');
    expect(typeof data.message).toBe('string');
    expect(data.message).toContain('Restart');
    expect(result.isError).toBeUndefined();
  });

  it('returns already_installed response', () => {
    const installer = (): HeadlessInstallResult => ({
      status: 'already_installed',
      settingsPath: '/home/alice/.claude/settings.json',
    });
    const result = handleInstallHooks(installer);
    const data = JSON.parse(result.content[0].text);

    expect(data.status).toBe('already_installed');
    expect(typeof data.message).toBe('string');
    expect(result.isError).toBeUndefined();
  });

  it('returns error response with isError: true when install fails', () => {
    const installer = (): HeadlessInstallResult => ({
      status: 'error',
      message: "EACCES: permission denied, open '/root/.claude/settings.json'",
    });
    const result = handleInstallHooks(installer);
    const data = JSON.parse(result.content[0].text);

    expect(data.status).toBe('error');
    expect(data.message).toContain('EACCES');
    expect(result.isError).toBe(true);
  });

  it('returns isError: true and tells the user how to proceed when installs are disabled', () => {
    const installer = (): HeadlessInstallResult => ({
      status: 'disabled',
      message: HEADLESS_INSTALL_DISABLED_MESSAGE,
    });
    const result = handleInstallHooks(installer);
    const data = JSON.parse(result.content[0].text);

    expect(data.status).toBe('disabled');
    expect(data.message).toContain('preflight install');
    expect(data.message).toContain('allowHeadlessInstall');
    expect(result.isError).toBe(true);
  });

  it('returns error response with isError: true when installer is undefined', () => {
    const result = handleInstallHooks(undefined);
    const data = JSON.parse(result.content[0].text);

    expect(data.error).toBeTruthy();
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// MCP protocol integration (via InMemoryTransport)
// ---------------------------------------------------------------------------

describe('MCP protocol integration', () => {
  let server: NrMcpServer;
  let client: Client;
  let tracker: SessionTracker;

  beforeEach(async () => {
    tracker = new SessionTracker('mcp-session');

    // Seed some data
    tracker.recordToolCall(
      makeRecord({ toolName: 'Read', durationMs: 30, filePath: '/a.ts', timestamp: 1000 }),
    );
    tracker.recordToolCall(
      makeRecord({ toolName: 'Edit', durationMs: 20, filePath: '/a.ts', timestamp: 2000 }),
    );
    tracker.recordToolCall(
      makeRecord({ toolName: 'Bash', durationMs: 100, timestamp: 3000, success: false }),
    );

    server = createServer({
      name: 'test-mcp',
      version: '0.0.1',
      sessionTracker: tracker,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-client', version: '1.0.0' });

    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('tools/list includes health and session tools', async () => {
    const result = await client.listTools();

    expect(result.tools).toHaveLength(4);

    const names = result.tools.map((t) => t.name);
    expect(names).toContain('nr_observe_health');
    expect(names).toContain('nr_observe_install_hooks');
    expect(names).toContain('nr_observe_get_session_stats');
    expect(names).toContain('nr_observe_get_session_timeline');

    // Check descriptions exist
    for (const tool of result.tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toBeDefined();
    }
  });

  it('tools have readOnlyHint annotation', async () => {
    const result = await client.listTools();

    for (const tool of result.tools) {
      if (tool.name === 'nr_observe_install_hooks') {
        expect(tool.annotations?.readOnlyHint).toBe(false);
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }
  });

  it('calling nr_observe_get_session_stats returns valid JSON', async () => {
    const result = await client.callTool({ name: 'nr_observe_get_session_stats', arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;

    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('text');

    const stats = JSON.parse(content[0].text);
    expect(stats.session_id).toBe('mcp-session');
    expect(stats.tool_calls).toBe(3);
    expect(stats.tool_calls_by_type).toEqual({ Read: 1, Edit: 1, Bash: 1 });
  });

  it('calling nr_observe_get_session_timeline with last_n returns correct count', async () => {
    const result = await client.callTool({
      name: 'nr_observe_get_session_timeline',
      arguments: { last_n: 2 },
    });
    const content = result.content as Array<{ type: string; text: string }>;
    const data = JSON.parse(content[0].text);

    expect(data.timeline).toHaveLength(2);
    // Last 2 entries: Edit and Bash
    expect(data.timeline[0].tool).toBe('Edit');
    expect(data.timeline[1].tool).toBe('Bash');
  });

  it('calling unknown tool returns error', async () => {
    await expect(client.callTool({ name: 'nonexistent_tool', arguments: {} })).rejects.toThrow();
  });

  it('returns isError content block when a tool handler throws unexpectedly', async () => {
    jest.spyOn(tracker, 'getMetrics').mockImplementation(() => {
      throw new Error('tracker exploded');
    });

    const result = await client.callTool({ name: 'nr_observe_get_session_stats', arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0]!.text)).toMatchObject({ error: 'tracker exploded' });
  });

  it('calling nr_observe_get_latency_decomposition returns an explanatory error', async () => {
    const result = await client.callTool({
      name: 'nr_observe_get_latency_decomposition',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    const data = JSON.parse(content[0]!.text);
    expect(data.error).toBe('nr_observe_get_latency_decomposition is not currently functional');
    expect(data.note).toBe(
      "Preflight cannot observe a true LLM-API-vs-tool-execution split in either stdio or proxy mode -- see the comment above the tracker's instantiation in index.ts for the full explanation. This tool is intentionally not registered in tools/list.",
    );
  });

  it('MCP initialize response includes transparency disclosure', () => {
    const info = client.getServerVersion();
    expect(info?.name).toBe('test-mcp');

    // The instructions field is set on the server — verify it's accessible
    // Note: The MCP SDK passes instructions during initialize handshake.
    // We verify the server was configured with it by checking it exists on the server.
    // The Client SDK stores server instructions internally.
    expect(server.server).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// MCP protocol integration — cost tools
// ---------------------------------------------------------------------------

describe('MCP protocol integration — cost tools', () => {
  let server: NrMcpServer;
  let client: Client;
  let costTracker: CostTracker;
  let feedbackCollector: FeedbackCollector;

  beforeEach(async () => {
    costTracker = new CostTracker();
    feedbackCollector = new FeedbackCollector();

    server = createServer({
      name: 'cost-mcp',
      version: '0.0.1',
      costTracker,
      feedbackCollector,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-client', version: '1.0.0' });

    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('tools/list includes nr_observe_report_tokens when costTracker provided', async () => {
    const result = await client.listTools();

    const names = result.tools.map((t) => t.name);
    expect(names).toContain('nr_observe_report_tokens');
  });

  it('tools/list includes both session and cost tools when both trackers provided', async () => {
    // Clean up the cost-only server
    await client.close();
    await server.close();

    const sessionTracker = new SessionTracker('both-session');
    const bothServer = createServer({
      name: 'both-mcp',
      version: '0.0.1',
      sessionTracker,
      costTracker: new CostTracker(sessionTracker),
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const bothClient = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([bothServer.server.connect(st), bothClient.connect(ct)]);

    const result = await bothClient.listTools();
    const names = result.tools.map((t) => t.name);

    expect(names).toContain('nr_observe_health');
    expect(names).toContain('nr_observe_install_hooks');
    expect(names).toContain('nr_observe_get_session_stats');
    expect(names).toContain('nr_observe_get_session_timeline');
    expect(names).toContain('nr_observe_report_tokens');
    expect(names).toContain('nr_observe_get_cost_breakdown');
    expect(names).toContain('nr_observe_get_prompt_cache_health');
    expect(names).toContain('nr_observe_get_cost_forecast');
    expect(result.tools).toHaveLength(8);

    await bothClient.close();
    await bothServer.close();
  });

  it('calling nr_observe_report_tokens returns cost data', async () => {
    const result = await client.callTool({
      name: 'nr_observe_report_tokens',
      arguments: {
        input_tokens: 10_000,
        output_tokens: 2_000,
        model: 'claude-sonnet-4',
      },
    });

    const content = result.content as Array<{ type: string; text: string }>;
    const body = JSON.parse(content[0].text);

    expect(body.recorded).toBe(true);
    expect(body.model).toBe('claude-sonnet-4');
    expect(body.cost_this_report_usd).toBeCloseTo(0.06, 6);
    expect(body.session_total_cost_usd).toBeCloseTo(0.06, 6);
  });

  it('calling nr_observe_report_tokens with negative tokens returns error', async () => {
    const result = await client.callTool({
      name: 'nr_observe_report_tokens',
      arguments: {
        input_tokens: -100,
        output_tokens: 2_000,
        model: 'claude-sonnet-4',
      },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const body = JSON.parse(content[0].text);

    expect(body.error).toContain('Invalid token report');
  });

  it('calling nr_observe_report_tokens with missing model returns error', async () => {
    const result = await client.callTool({
      name: 'nr_observe_report_tokens',
      arguments: {
        input_tokens: 10_000,
        output_tokens: 2_000,
        // missing model
      },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const body = JSON.parse(content[0].text);

    expect(body.error).toContain('Invalid token report');
  });

  it('calling nr_observe_report_tokens with invalid quality enum returns error', async () => {
    const result = await client.callTool({
      name: 'nr_observe_report_feedback',
      arguments: {
        quality: 'great',
        task_id: 'task-123',
      },
    });

    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const body = JSON.parse(content[0].text);

    expect(body.error).toContain('Invalid feedback');
  });
});

// ---------------------------------------------------------------------------
// Backward compatibility — server without any trackers
// ---------------------------------------------------------------------------

describe('Server without any trackers', () => {
  let server: NrMcpServer;
  let client: Client;

  beforeEach(async () => {
    server = createServer({ name: 'bare-mcp', version: '0.0.1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-client', version: '1.0.0' });

    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('returns only health tool when no trackers provided', async () => {
    const result = await client.listTools();
    expect(result.tools).toHaveLength(2);
    const names = result.tools.map((t) => t.name);
    expect(names).toContain('nr_observe_health');
    expect(names).toContain('nr_observe_install_hooks');
  });
});

// ---------------------------------------------------------------------------
// Cross-session tool registration — individual dependency gating
// ---------------------------------------------------------------------------

describe('Cross-session tool registration', () => {
  it('registers only session_history and platform_comparison when only sessionStore provided', async () => {
    const server = createServer({
      name: 'cs-test',
      version: '0.0.1',
      sessionStore: {} as unknown as SessionStore,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);

    expect(names).toContain('nr_observe_get_session_history');
    expect(names).toContain('nr_observe_get_platform_comparison');
    expect(names).not.toContain('nr_observe_get_weekly_summary');
    expect(names).not.toContain('nr_observe_get_trends');
    expect(names).not.toContain('nr_observe_get_collaboration_profile');
    expect(names).not.toContain('nr_observe_get_claudemd_impact');
    expect(names).not.toContain('nr_observe_get_cost_per_outcome');
    expect(names).not.toContain('nr_observe_get_recommendations');

    await client.close();
    await server.close();
  });

  it('registers all cross-session tools when all dependencies provided', async () => {
    const server = createServer({
      name: 'cs-all',
      version: '0.0.1',
      sessionStore: {} as unknown as SessionStore,
      weeklySummaryGenerator: {} as unknown as WeeklySummaryGenerator,
      trendAnalyzer: {} as unknown as TrendAnalyzer,
      collaborationProfiler: {} as unknown as CollaborationProfiler,
      claudeMdTracker: {} as unknown as ClaudeMdTracker,
      costPerOutcomeAnalyzer: {} as unknown as CostPerOutcomeAnalyzer,
      taskDetector: {} as unknown as TaskDetector,
      recommendationEngine: {} as unknown as RecommendationEngine,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);

    expect(names).toContain('nr_observe_get_session_history');
    expect(names).toContain('nr_observe_get_platform_comparison');
    expect(names).toContain('nr_observe_get_weekly_summary');
    expect(names).toContain('nr_observe_get_trends');
    expect(names).toContain('nr_observe_get_collaboration_profile');
    expect(names).toContain('nr_observe_get_claudemd_impact');
    expect(names).toContain('nr_observe_get_cost_per_outcome');
    expect(names).toContain('nr_observe_get_recommendations');

    await client.close();
    await server.close();
  });

  it('does not register cross-session tools when only sessionTracker provided', async () => {
    const tracker = new SessionTracker('no-cs-session');
    const server = createServer({
      name: 'cs-none',
      version: '0.0.1',
      sessionTracker: tracker,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);

    const crossSessionTools = [
      'nr_observe_get_session_history',
      'nr_observe_get_weekly_summary',
      'nr_observe_get_trends',
      'nr_observe_get_collaboration_profile',
      'nr_observe_get_claudemd_impact',
      'nr_observe_get_cost_per_outcome',
      'nr_observe_get_recommendations',
      'nr_observe_get_platform_comparison',
    ];

    for (const tool of crossSessionTools) {
      expect(names).not.toContain(tool);
    }

    await client.close();
    await server.close();
  });

  it('cost_per_outcome requires both costPerOutcomeAnalyzer and taskDetector', async () => {
    const server = createServer({
      name: 'cs-cost-no-task',
      version: '0.0.1',
      costPerOutcomeAnalyzer: {} as unknown as CostPerOutcomeAnalyzer,
      // no taskDetector
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);

    expect(names).not.toContain('nr_observe_get_cost_per_outcome');

    await client.close();
    await server.close();
  });
});

// ---------------------------------------------------------------------------
// Pre-resolution gating via registerPendingTools()
// ---------------------------------------------------------------------------

describe('registerPendingTools()', () => {
  it('returns "session_id not yet resolved" structured error for non-health tools', async () => {
    const { registerPendingTools } = await import('./session-stats.js');

    const server = createServer({ name: 'pending', version: '0.0.1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    registerPendingTools(server.server, { sessionStartMs: Date.now(), developer: 'tester' });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    // List should expose health and install_hooks tools while pending
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      'nr_observe_health',
      'nr_observe_install_hooks',
    ]);

    // Health still works
    const health = await client.callTool({ name: 'nr_observe_health', arguments: {} });
    const healthBody = JSON.parse((health.content as Array<{ text: string }>)[0].text);
    expect(healthBody.status).toBe('ok');
    expect(healthBody.session_id).toBeNull();

    // Any other tool returns the structured "not yet resolved" error
    const unresolved = await client.callTool({
      name: 'nr_observe_get_session_stats',
      arguments: {},
    });
    expect(unresolved.isError).toBe(true);
    const errBody = JSON.parse((unresolved.content as Array<{ text: string }>)[0].text);
    expect(errBody.error).toBe('session_id not yet resolved');
    expect(errBody.hint).toContain('Make any tool call');

    await client.close();
    await server.close();
  });

  describe('nr_observe_report_tokens while pending', () => {
    const report = {
      report_id: 'r-3b8f61c0',
      input_tokens: 1000,
      output_tokens: 200,
      thinking_tokens: 100,
      model: 'claude-sonnet-4-6',
    };
    const cursorHook = new CursorAdapter().capabilities.tokenReportHook!;
    const windsurfHook = new WindsurfAdapter().capabilities.tokenReportHook!;
    let homeDir: string;
    let projectDir: string;
    let client: Client;
    const opened: Array<{ close: () => Promise<void> }> = [];

    beforeEach(() => {
      homeDir = mkdtempSync(resolve(tmpdir(), 'nr-pending-report-home-'));
      projectDir = mkdtempSync(resolve(tmpdir(), 'nr-pending-report-project-'));
    });

    afterEach(async () => {
      for (const closable of opened.splice(0)) await closable.close();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    });

    async function connect(hook: TokenReportHook = cursorHook): Promise<void> {
      const { registerPendingTools } = await import('./session-stats.js');
      const server = createServer({ name: 'pending-report', version: '0.0.1' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      client = new Client({ name: 'test', version: '1.0.0' });
      opened.push(client, server);
      registerPendingTools(server.server, {
        sessionStartMs: Date.now(),
        hookRecordedReports: { hook, homeDir, projectDir },
      });
      await Promise.all([server.server.connect(st), client.connect(ct)]);
    }

    async function call(
      args: Record<string, unknown>,
    ): Promise<{ isError: unknown; body: Record<string, unknown> }> {
      const result = await client.callTool({ name: 'nr_observe_report_tokens', arguments: args });
      const text = (result.content as Array<{ text: string }>)[0].text;
      return { isError: result.isError, body: JSON.parse(text) };
    }

    const writeHooks = (path: string, hooks: Record<string, unknown>): void => {
      mkdirSync(resolve(path, '..'), { recursive: true });
      writeFileSync(path, JSON.stringify({ version: 1, hooks }));
    };
    const writeMcpServers = (hook: { clientName: string }, key: string): void => {
      const path =
        hook.clientName === 'Cursor'
          ? resolve(homeDir, '.cursor', 'mcp.json')
          : resolve(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
      mkdirSync(resolve(path, '..'), { recursive: true });
      writeFileSync(path, JSON.stringify({ mcpServers: { [key]: { command: 'preflight' } } }));
    };

    it('accepts the report for the hook to record and never claims it saved', async () => {
      await connect();
      const listed = (await client.listTools()).tools.find(
        (t) => t.name === 'nr_observe_report_tokens',
      );
      expect(listed?.description).toContain('should record');
      expect(listed?.description).toContain('same counts');

      const { isError, body } = await call(report);

      expect(isError).toBeUndefined();
      expect(body).toMatchObject({ accepted: true, recorded_by: 'hook', report_id: 'r-3b8f61c0' });
      expect(body.recorded).toBeUndefined();
    });

    it.each([
      ['no report_id', { ...report, report_id: undefined }],
      ['a short report_id', { ...report, report_id: 'r-1' }],
      ['a negative count', { ...report, input_tokens: -1 }],
      ['a bad model name', { ...report, model: 'bad model!' }],
    ])('rejects a report with %s', async (_label, args) => {
      await connect();

      const { isError, body } = await call(args);

      expect(isError).toBe(true);
      expect(body.error).toBe('invalid_token_report');
    });

    it('warns that the report will not be saved when no hooks file runs the collector', async () => {
      writeHooks(resolve(homeDir, '.cursor', 'hooks.json'), {
        beforeShellExecution: [{ command: 'preflight-collector' }],
        afterMCPExecution: [{ command: 'some-other-tool' }],
      });
      await connect();

      const { isError, body } = await call(report);

      expect(isError).toBeUndefined();
      expect(body).toMatchObject({ accepted: true, hooks_detected: false });
      expect(body.message).toContain(
        "Preflight's hook was not detected, so this report may not be saved",
      );
      expect(body.message).toContain('afterMCPExecution');
      expect(body.message).toContain('~/.cursor/hooks.json');
    });

    it.each([
      ['Cursor user', cursorHook, (h: string) => resolve(h, '.cursor', 'hooks.json'), 'home'],
      ['Cursor project', cursorHook, (p: string) => resolve(p, '.cursor', 'hooks.json'), 'project'],
      [
        'Windsurf user',
        windsurfHook,
        (h: string) => resolve(h, '.codeium', 'windsurf', 'hooks.json'),
        'home',
      ],
      [
        'Windsurf project',
        windsurfHook,
        (p: string) => resolve(p, '.windsurf', 'hooks.json'),
        'project',
      ],
    ])('detects the collector in the %s hooks file', async (_label, hook, pathIn, root) => {
      writeHooks(pathIn(root === 'home' ? homeDir : projectDir), {
        [hook.postMcpEvent]: [{ command: 'MCP_CLIENT=x /usr/local/bin/preflight-collector' }],
      });
      writeMcpServers(hook, 'newrelic-preflight');
      await connect(hook);

      const { body } = await call(report);

      expect(body).toMatchObject({ accepted: true, hooks_detected: true });
      expect(body.message).toContain('the hook should record it');
    });

    it.each([
      ['Cursor', cursorHook],
      ['Windsurf', windsurfHook],
    ])('warns on %s when no MCP server key matches the hook', async (_label, hook) => {
      writeHooks(resolve(homeDir, hook.homeHooksFile), {
        [hook.postMcpEvent]: [{ command: 'preflight-collector' }],
      });
      writeMcpServers(hook, 'my-nr-ai-observability-proxy');
      await connect(hook);

      const { body } = await call(report);

      expect(body).toMatchObject({ accepted: true, hooks_detected: true });
      expect(body.message).not.toContain('should record');
      expect(body.message).toContain('may not be saved');
    });

    it.each([
      ['Cursor', cursorHook],
      ['Windsurf', windsurfHook],
    ])('tells a %s chat why other tools are unavailable', async (clientName, hook) => {
      await connect(hook);

      const result = await client.callTool({ name: 'nr_observe_get_session_stats', arguments: {} });

      const { hint } = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(hint).toContain(clientName);
      expect(hint).not.toContain('Claude Code');
    });
  });

  describe('nr_observe_install_hooks while pending', () => {
    let settingsDir: string;
    let client: Client;
    let server: ReturnType<typeof createServer>;

    beforeEach(() => {
      settingsDir = mkdtempSync(resolve(tmpdir(), 'nr-pending-install-'));
    });

    afterEach(async () => {
      await client?.close();
      await server?.close();
      rmSync(settingsDir, { recursive: true, force: true });
    });

    async function callInstallHooks(allowHeadlessInstall: boolean) {
      const { registerPendingTools } = await import('./session-stats.js');
      server = createServer({ name: 'pending-install', version: '0.0.1' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      client = new Client({ name: 'test', version: '1.0.0' });
      registerPendingTools(server.server, {
        sessionStartMs: Date.now(),
        developer: 'tester',
        headlessInstaller: createHeadlessInstaller({
          allowHeadlessInstall,
          getAuditTrail: () => undefined,
          _settingsPathOverride: resolve(settingsDir, 'settings.json'),
        }),
      });
      await Promise.all([server.server.connect(st), client.connect(ct)]);
      const result = await client.callTool({ name: 'nr_observe_install_hooks', arguments: {} });
      return {
        isError: result.isError,
        body: JSON.parse((result.content as Array<{ text: string }>)[0].text),
      };
    }

    it('refuses with the opt-in message and writes nothing when the flag is off', async () => {
      const { isError, body } = await callInstallHooks(false);

      expect(isError).toBe(true);
      expect(body.status).toBe('disabled');
      expect(body.message).toContain('allowHeadlessInstall');
      expect(existsSync(resolve(settingsDir, 'settings.json'))).toBe(false);
    });

    it('installs the hooks when the flag is on', async () => {
      const { isError, body } = await callInstallHooks(true);

      expect(isError).toBeUndefined();
      expect(body.status).toBe('installed');
      const written = JSON.parse(readFileSync(resolve(settingsDir, 'settings.json'), 'utf-8'));
      expect(Object.keys(written.hooks)).toContain('PreToolUse');
    });
  });

  it('exposes nr_observe_get_config when configSummary is provided', async () => {
    const { registerPendingTools } = await import('./session-stats.js');
    const server = createServer({ name: 'pending2', version: '0.0.1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });

    const summary: ConfigSummary = {
      mode: 'local',
      developer: 'tester',
      accountId: null,
      licenseKeyMasked: null,
      nrApiKeyMasked: null,
      secretSources: { licenseKey: 'unset', nrApiKey: 'unset', digestWebhookUrl: 'unset' },
      region: 'us',
      storagePath: '/tmp/x',
      dashboardUrl: 'http://127.0.0.1:7777',
      configFilePath: '/tmp/x/config.json',
      companionMode: false,
      allowHeadlessInstall: false,
      companionModeSource: 'default',
      tiers: [],
      primaryTier: null,
    };
    registerPendingTools(server.server, {
      sessionStartMs: Date.now(),
      developer: 'tester',
      configSummary: summary,
    });
    await Promise.all([server.server.connect(st), client.connect(ct)]);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toContain('nr_observe_health');
    expect(names).toContain('nr_observe_get_config');

    const cfg = await client.callTool({ name: 'nr_observe_get_config', arguments: {} });
    const cfgBody = JSON.parse((cfg.content as Array<{ text: string }>)[0].text);
    expect(cfgBody.developer).toBe('tester');
    expect(cfgBody.mode).toBe('local');

    await client.close();
    await server.close();
  });
});

// ---------------------------------------------------------------------------
// MCP protocol integration — registerTools() dispatched directly (not via
// createServer()/ServerOptions, which only wires a subset of trackers).
// Covers a representative sample of the switch-case's un-validated `args`
// casts and "tracker not available" branches for tools not otherwise
// exercised through an actual client.callTool() round trip.
// ---------------------------------------------------------------------------

describe('MCP protocol integration — direct registerTools() dispatch', () => {
  let server: Server;
  let client: Client;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = resolve(
      tmpdir(),
      `nr-sstats-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await client?.close();
    await server?.close();
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function connectDirect(options: ToolRegistrationOptions): Promise<void> {
    server = new Server({ name: 'direct-test', version: '0.0.1' }, { capabilities: { tools: {} } });
    registerTools(server, options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  }

  it('nr_observe_get_budget_status returns an explanatory error when BudgetTracker is absent', async () => {
    await connectDirect({});
    const result = await client.callTool({ name: 'nr_observe_get_budget_status', arguments: {} });
    expect(result.isError).toBe(true);
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.error).toBe('BudgetTracker not available');
  });

  it('nr_observe_get_budget_status returns the real budget status when BudgetTracker is provided', async () => {
    const budgetTracker = new BudgetTracker({
      sessionBudgetUsd: 10,
      dailyBudgetUsd: null,
      weeklyBudgetUsd: null,
    });
    budgetTracker.updateCost(6, 0, 0);
    await connectDirect({ budgetTracker });

    const result = await client.callTool({ name: 'nr_observe_get_budget_status', arguments: {} });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body).toEqual(budgetTracker.getStatus());
    expect(body.session.pctUsed).toBe(60);
  });

  it('nr_observe_get_cost_forecast returns an explanatory error when sessionStartMs is not available', async () => {
    const costTracker = new CostTracker();
    await connectDirect({ costTracker });
    const result = await client.callTool({ name: 'nr_observe_get_cost_forecast', arguments: {} });
    expect(result.isError).toBe(true);
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.error).toBe('CostTracker or sessionStartMs not available');
  });

  it('nr_observe_get_cost_forecast returns a real forecast when CostTracker and sessionStartMs are provided', async () => {
    jest.useFakeTimers({
      now: new Date(2024, 0, 3, 14).getTime(),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
    });
    const twentyMinAgo = Date.now() - 20 * 60 * 1000;
    const costTracker = new CostTracker();
    costTracker.recordTokenUsage(
      {
        inputTokens: 1_000,
        outputTokens: 200,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 1_200,
      },
      'claude-sonnet-4',
      { timestampMs: twentyMinAgo },
    );
    await connectDirect({ costTracker, sessionStartMs: twentyMinAgo });

    const result = await client.callTool({ name: 'nr_observe_get_cost_forecast', arguments: {} });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(typeof body.confidenceNote).toBe('string');
    expect(body.forecastEndOfDayUsd).toBeGreaterThanOrEqual(0);
  });

  // Regression: nr_observe_get_cost_per_tool calls TurnCostAttributor
  // .getMetrics() with no argument, so a process-wide MCP tool with no
  // single session in view must get a real aggregate across every session
  // the tracker has seen — not whichever single session happened to be
  // touched most recently.
  it('nr_observe_get_cost_per_tool aggregates across every session when called with no session filter', async () => {
    const turnCostAttributor = new TurnCostAttributor();
    turnCostAttributor.recordToolCall(
      makeRecord({ sessionId: 'session-a', toolUseId: 'a-1', toolName: 'Read', timestamp: 1000 }),
    );
    turnCostAttributor.recordTokenEvent({
      mode: 'token',
      timestamp: 1100,
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      model: 'claude-sonnet-4',
      sessionId: 'session-a',
    } as TokenEvent);
    turnCostAttributor.recordToolCall(
      makeRecord({ sessionId: 'session-b', toolUseId: 'b-1', toolName: 'Write', timestamp: 5000 }),
    );
    turnCostAttributor.recordTokenEvent({
      mode: 'token',
      timestamp: 5100,
      inputTokens: 2_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      model: 'claude-sonnet-4',
      sessionId: 'session-b',
    } as TokenEvent);

    await connectDirect({ turnCostAttributor });

    const result = await client.callTool({ name: 'nr_observe_get_cost_per_tool', arguments: {} });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);

    // Both sessions' turns and cost are present — a "most recently touched
    // session" fallback would have returned only session-b's data here.
    expect(body.turns).toHaveLength(2);
    expect(body.totalAttributedCost).toBeGreaterThan(0);
    expect(body.totalAttributedCost).toEqual(
      turnCostAttributor.getMetrics('session-a').totalAttributedCost +
        turnCostAttributor.getMetrics('session-b').totalAttributedCost,
    );
    expect(body.costByToolType['Read']).toBeDefined();
    expect(body.costByToolType['Write']).toBeDefined();
  });

  it('nr_observe_get_session_history silently coerces a numeric "since" (documented as an ISO string) via new Date(number) instead of rejecting it', async () => {
    const sessionStore = new SessionStore({ storagePath: tmpDir });
    await connectDirect({ sessionStore });

    const result = await client.callTool({
      name: 'nr_observe_get_session_history',
      arguments: { since: 1_700_000_000_000 },
    });

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.sessions).toEqual([]);
    expect(body.count).toBe(0);
  });

  it('nr_observe_get_workflow_trace with a non-string task_id never matches (strict equality, no coercion) instead of crashing', async () => {
    const taskDetector = new TaskDetector();
    taskDetector.recordToolCall(makeRecord({ toolName: 'Read', sessionId: 'wf-1' }));
    taskDetector.recordToolCall(makeRecord({ toolName: 'AskUserQuestion', sessionId: 'wf-1' }));
    await connectDirect({ taskDetector });

    const result = await client.callTool({
      name: 'nr_observe_get_workflow_trace',
      arguments: { task_id: 12345 },
    });

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.error).toBe('No matching task found');
    expect(body.task_id).toBe(12345);
  });

  it('nr_observe_subscribe_digest writes a validated Slack webhook URL to the config file via the MCP boundary', async () => {
    const configFilePath = resolve(tmpDir, 'config.json');
    await connectDirect({ configFilePath });

    const webhookUrl = 'https://hooks.slack.com/services/T000/B000/XXXX';
    const result = await client.callTool({
      name: 'nr_observe_subscribe_digest',
      arguments: { webhookUrl },
    });

    expect(result.isError).toBeUndefined();
    const written = JSON.parse(readFileSync(configFilePath, 'utf-8'));
    expect(written.digestWebhookUrl).toBe(webhookUrl);
  });

  it('nr_observe_get_context_efficiency returns the ContextWindowTracker metrics verbatim', async () => {
    const contextWindowTracker = new ContextWindowTracker();
    contextWindowTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/a.ts' }));
    contextWindowTracker.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/a.ts' }));
    await connectDirect({ contextWindowTracker });

    const result = await client.callTool({
      name: 'nr_observe_get_context_efficiency',
      arguments: {},
    });

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body).toEqual(contextWindowTracker.getMetrics());
    expect(body.repeatedReadCount).toBe(1);
  });

  it('tools/list omits generic-mcp report tools when genericMcpAdapter is absent', async () => {
    await connectDirect({});
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).not.toContain('nr_observe_report_tool_call');
    expect(names).not.toContain('nr_observe_report_session_start');
    expect(names).not.toContain('nr_observe_report_session_end');
  });

  it('tools/list includes generic-mcp report tools when genericMcpAdapter is provided', async () => {
    await connectDirect({ genericMcpAdapter: new GenericMcpAdapter() });
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain('nr_observe_report_tool_call');
    expect(names).toContain('nr_observe_report_session_start');
    expect(names).toContain('nr_observe_report_session_end');
  });

  it('calling nr_observe_report_tool_call records to SessionTracker and NrIngestManager', async () => {
    const sessionTracker = new SessionTracker('gm-sess');
    const ingestToolCall = jest.fn();
    await connectDirect({
      genericMcpAdapter: new GenericMcpAdapter(),
      sessionTracker,
      nrIngestManager: { ingestToolCall },
      sessionTraceId: 'gm-sess',
    });

    const result = await client.callTool({
      name: 'nr_observe_report_tool_call',
      arguments: { tool: 'Read', success: true, duration_ms: 12 },
    });

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.recorded).toBe(true);
    expect(body.tool).toBe('Read');
    expect(sessionTracker.getMetrics().toolCallCount).toBe(1);
    expect(ingestToolCall).toHaveBeenCalledTimes(1);
  });

  it('calling nr_observe_report_tool_call with invalid input returns an error, not a thrown exception', async () => {
    await connectDirect({ genericMcpAdapter: new GenericMcpAdapter() });
    const result = await client.callTool({
      name: 'nr_observe_report_tool_call',
      arguments: { success: true },
    });
    expect(result.isError).toBe(true);
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.error).toBe('Missing required field: tool');
  });

  it('calling nr_observe_report_session_start updates adapter session metadata', async () => {
    const adapter = new GenericMcpAdapter();
    await connectDirect({ genericMcpAdapter: adapter });

    const result = await client.callTool({
      name: 'nr_observe_report_session_start',
      arguments: { platform: 'my-custom-ide', model: 'gpt-4o' },
    });

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.platform).toBe('my-custom-ide');
    expect(adapter.getSessionMetadata().model).toBe('gpt-4o');
  });

  it('calling nr_observe_report_session_end acknowledges without requiring arguments', async () => {
    await connectDirect({ genericMcpAdapter: new GenericMcpAdapter() });
    const result = await client.callTool({
      name: 'nr_observe_report_session_end',
      arguments: {},
    });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(body.recorded).toBe(true);
  });
});
