import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync, spawnSync } from 'node:child_process';
import {
  loadMcpConfig,
  MissingCloudCredentialError,
  redactIdentifier,
  redactSensitive,
  sanitizeDeveloper,
  normalizeDeveloperName,
  validateConfigFile,
  resolveCompanionMode,
  findReceiverDoubleCount,
  resolveStartupLogLevel,
} from './config.js';
import type { CompanionModeSource, McpServerConfig } from './config.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let savedEnv: NodeJS.ProcessEnv;
let tmpDir: string;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  savedEnv = { ...process.env };
  // mkdtempSync, not a `Date.now()` name: two jest processes starting a test
  // in the same millisecond would otherwise share (and delete) one directory.
  tmpDir = mkdtempSync(resolve(tmpdir(), 'nr-mcp-test-'));

  // Clear all relevant env vars to isolate tests
  delete process.env.NEW_RELIC_LICENSE_KEY;
  delete process.env.NEW_RELIC_ACCOUNT_ID;
  delete process.env.NEW_RELIC_AI_MCP_APP_NAME;
  delete process.env.NEW_RELIC_AI_MCP_DEVELOPER;
  delete process.env.NEW_RELIC_AI_MCP_ENABLED;
  delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
  delete process.env.NEW_RELIC_AI_MCP_STORAGE_PATH;
  delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
  delete process.env.NEW_RELIC_AI_MCP_PORT;
  delete process.env.NEW_RELIC_AI_MCP_LOG_LEVEL;
  delete process.env.NEW_RELIC_AI_LOG_LEVEL;
  delete process.env.NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS;
  delete process.env.NEW_RELIC_AI_MCP_HARVEST_METRICS_MS;
  delete process.env.NEW_RELIC_HOST;
  delete process.env.NEW_RELIC_AI_MCP_PROXY_UPSTREAMS;
  delete process.env.NEW_RELIC_AI_HIGH_SECURITY;
  delete process.env.NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL;
  delete process.env.NEW_RELIC_AI_PRICING_REFRESH;
  delete process.env.NEW_RELIC_AI_MODEL;
  delete process.env.NEW_RELIC_AI_SESSION_BUDGET_USD;
  delete process.env.NEW_RELIC_AI_DAILY_BUDGET_USD;
  delete process.env.NEW_RELIC_AI_WEEKLY_BUDGET_USD;
  delete process.env.NEW_RELIC_AI_TEAM_ID;
  delete process.env.NEW_RELIC_AI_PROJECT_ID;
  delete process.env.NEW_RELIC_AI_ORG_ID;
  delete process.env.NEW_RELIC_AI_REPO_URL;
  delete process.env.NEW_RELIC_AI_REPO_URL_ENABLED;
  delete process.env.NEW_RELIC_API_KEY;
  delete process.env.NR_AI_MODE;
  // Most fixtures below set credentials without asserting on mode; an explicit
  // 'cloud' here keeps them exercising that behavior as before mode became
  // fail-closed. Tests of mode resolution itself override or delete this.
  process.env.NR_AI_MODE = 'cloud';
  delete process.env.NR_AI_DASHBOARD_PORT;
  delete process.env.NR_AI_DASHBOARD_HOST;
  delete process.env.NR_AI_DASHBOARD_OPEN;
  delete process.env.NEW_RELIC_AI_RETAIN_SESSIONS_DAYS;
  delete process.env.NEW_RELIC_AI_RETENTION_POLICY;
  delete process.env.NR_AI_COMPANION_MODE;
  delete process.env.NEW_RELIC_AI_HOMELAB_URL;
  delete process.env.NEW_RELIC_AI_HOMELAB_TOKEN;
  delete process.env.NEW_RELIC_AI_HOMELAB_SERVER_PORT;
  delete process.env.NEW_RELIC_AI_HOMELAB_BIND_ADDRESS;
});

afterEach(() => {
  process.env = savedEnv;
  stderrSpy.mockRestore();
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeConfigFile(data: Record<string, unknown>): string {
  const path = resolve(tmpDir, 'config.json');
  writeFileSync(path, JSON.stringify(data));
  return path;
}

describe('loadMcpConfig()', () => {
  it('throws with descriptive error when licenseKey is missing', () => {
    const configPath = writeConfigFile({ accountId: '12345' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /Missing required configuration: licenseKey/,
    );
  });

  it('loads without an accountId and leaves it undefined', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.accountId).toBeUndefined();
    expect(config.tiers).toEqual([
      {
        name: 'default',
        destination: { type: 'nr', licenseKey: 'test-key-1234567890' },
        eventTypes: ['*'],
      },
    ]);
  });

  // accountId format validation
  it('throws when accountId contains path-traversal characters', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '123/../other';
    const configPath = writeConfigFile({});
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /accountId must be 1–12 decimal digits/,
    );
  });

  it('throws when accountId is non-numeric', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    const configPath = writeConfigFile({ accountId: 'not-a-number' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /accountId must be 1–12 decimal digits/,
    );
  });

  it('throws when accountId exceeds 12 digits', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    const configPath = writeConfigFile({ accountId: '1234567890123' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /accountId must be 1–12 decimal digits/,
    );
  });

  it('loads required fields from config file', () => {
    const configPath = writeConfigFile({
      licenseKey: 'file-key-123',
      accountId: '99999',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.licenseKey).toBe('file-key-123');
    expect(config.accountId).toBe('99999');
  });

  // envInt bounds clamping for harvest intervals and port
  it('clamps harvest events interval to minimum 100ms', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS = '-1';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.events).toBe(100);
  });

  it('clamps harvest metrics interval to minimum 100ms', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_HARVEST_METRICS_MS = '0';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.metrics).toBe(100);
  });

  it('clamps harvest interval to maximum 3_600_000ms', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS = '999999999';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.events).toBe(3_600_000);
  });

  it('clamps port to valid TCP range 1–65535', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PORT = '99999';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.port).toBe(65535);
  });

  it('clamps port to minimum 1', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PORT = '0';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.port).toBe(1);
  });

  it('accepts a valid port within range', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PORT = '8080';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.port).toBe(8080);
  });

  it('env vars override config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'env-key-456';
    process.env.NEW_RELIC_ACCOUNT_ID = '11111';
    const configPath = writeConfigFile({
      licenseKey: 'file-key-123',
      accountId: '99999',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.licenseKey).toBe('env-key-456');
    expect(config.accountId).toBe('11111');
  });

  it('CLI options override env vars and config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PORT = '5555';
    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'debug';
    const configPath = writeConfigFile({ port: 3333, logLevel: 'warn' });

    const config = loadMcpConfig({
      config: configPath,
      port: 7777,
      logLevel: 'error',
    });
    expect(config.port).toBe(7777);
    expect(config.logLevel).toBe('error');
  });

  it('uses NEW_RELIC_AI_LOG_LEVEL when no flag or NEW_RELIC_AI_MCP_LOG_LEVEL is set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'error';
    const configPath = writeConfigFile({ logLevel: 'warn' });

    const config = loadMcpConfig({ config: configPath });
    expect(config.logLevel).toBe('error');
  });

  it('prefers NEW_RELIC_AI_MCP_LOG_LEVEL over NEW_RELIC_AI_LOG_LEVEL', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'debug';
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'error';
    const configPath = writeConfigFile({});

    const config = loadMcpConfig({ config: configPath });
    expect(config.logLevel).toBe('debug');
  });

  it('uses the config file logLevel only when no flag or environment variable sets it', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ logLevel: 'warn' });
    expect(loadMcpConfig({ config: configPath }).logLevel).toBe('warn');

    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'debug';
    expect(loadMcpConfig({ config: configPath }).logLevel).toBe('debug');
  });

  it('uses correct default values', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });

    expect(config.appName).toBe('preflight');
    expect(config.model).toBe('claude-sonnet-4-6');
    expect(config.enabled).toBe(true);
    expect(config.recordContent).toBe(false);
    expect(config.port).toBe(9847);
    expect(config.logLevel).toBe('info');
    expect(config.harvestIntervalMs.events).toBe(5000);
    expect(config.harvestIntervalMs.metrics).toBe(60000);
    expect(config.collectorHost).toBeNull();
  });

  it('model can be overridden via NEW_RELIC_AI_MODEL env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MODEL = 'claude-opus-4-7';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.model).toBe('claude-opus-4-7');
  });

  it('model can be set via config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ model: 'claude-haiku-4-5' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.model).toBe('claude-haiku-4-5');
  });

  it('platformTarget is read from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ platformTarget: 'wsl-linux-cc' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.platformTarget).toBe('wsl-linux-cc');
  });

  it('platformTarget is undefined when absent from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.platformTarget).toBeUndefined();
  });

  it('developer defaults to $USER env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.USER = 'testuser';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('testuser');
  });

  it('developer from env overrides $USER', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.USER = 'testuser';
    process.env.NEW_RELIC_AI_MCP_DEVELOPER = 'alice';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('alice');
  });

  it('developer from config file overrides $USER', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.USER = 'testuser';
    const configPath = writeConfigFile({ developer: 'bob' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('bob');
  });

  it('EU license key sets collectorHost to eu', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'eu01xx-key-123456';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.collectorHost).toBe('eu');
  });

  it('US license key leaves collectorHost null', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'us-key-123456';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.collectorHost).toBeNull();
  });

  it('explicit collectorHost overrides license key detection', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'us-key-123456';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_HOST = 'custom-collector.example.com';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.collectorHost).toBe('custom-collector.example.com');
  });

  it('boolean env vars work correctly', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_ENABLED = 'false';
    process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.enabled).toBe(false);
    expect(config.recordContent).toBe(true);
  });

  it('returns a frozen object', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(() => {
      (config as Record<string, unknown>).appName = 'hacked';
    }).toThrow();
  });

  it('gracefully handles missing config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: '/nonexistent/path/config.json' });
    expect(config.licenseKey).toBe('test-key');
  });

  it('throws on invalid JSON in config file', () => {
    const path = resolve(tmpDir, 'bad.json');
    writeFileSync(path, 'not json{{{');
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    expect(() => loadMcpConfig({ config: path })).toThrow(/Config file parsing failed/);
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/error/);
    expect(stderrOutput).toMatch(/Invalid JSON in config file/);
  });

  it('throws on invalid config file schema', () => {
    const path = resolve(tmpDir, 'bad-schema.json');
    writeFileSync(
      path,
      JSON.stringify({
        sessionBudgetUsd: 'not-a-number', // should be number
        licenseKey: 'test-key',
        accountId: '12345',
      }),
    );
    process.env.NEW_RELIC_LICENSE_KEY = 'ignored';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    expect(() => loadMcpConfig({ config: path })).toThrow(/Config file validation failed/);
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/error/);
    expect(stderrOutput).toMatch(/validation failed/);
  });

  // Pre-launch: schema-evolution friendliness. Unknown keys must NOT brick
  // the server on upgrade. We log a warning and keep going (the unknown key
  // is dropped from the resolved config).
  it('tolerates unknown top-level fields in config file and warns (task #22)', () => {
    const path = resolve(tmpDir, 'unknown-fields.json');
    writeFileSync(
      path,
      JSON.stringify({
        licenseKey: 'test-key',
        accountId: '12345',
        unknownField: 'should-be-ignored',
        anotherFutureField: 42,
      }),
    );
    process.env.NEW_RELIC_LICENSE_KEY = 'ignored';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    expect(() => loadMcpConfig({ config: path })).not.toThrow();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/Unknown keys in config file/);
    expect(stderrOutput).toContain('unknownField');
    expect(stderrOutput).toContain('anotherFutureField');
  });

  it('loads an empty {} config file successfully (task #22)', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'empty.json');
    writeFileSync(path, JSON.stringify({}));
    const config = loadMcpConfig({ config: path });
    expect(config.licenseKey).toBe('test-key');
    expect(config.accountId).toBe('12345');
    // No unknown-keys warning when file is empty
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Unknown keys in config file/);
  });

  it('does not warn about repoUrl as an unknown config-file key (regression: was missing from ConfigFileSchema)', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'repo-url.json');
    writeFileSync(
      path,
      JSON.stringify({ projectId: 'myorg/myrepo', repoUrl: 'https://example.test/x' }),
    );
    const config = loadMcpConfig({ config: path });
    expect(config.repoUrl).toBe('https://example.test/x');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Unknown keys in config file/);
  });

  it('does not warn about a saved reportedSpend as an unknown config-file key', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'reported-spend.json');
    writeFileSync(
      path,
      JSON.stringify({
        reportedSpend: [
          { periodKind: 'daily', amountUsd: 42.5, asOf: '2026-11-07T10:00:00.000Z' },
          { periodKind: 'weekly', amountUsd: 0, asOf: '2026-11-07T10:00:00.000Z' },
        ],
      }),
    );
    loadMcpConfig({ config: path });
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Unknown keys in config file/);
  });

  it('does not warn about reportedSpendFile and leaves it out of the loaded config', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'reported-spend-file.json');
    writeFileSync(path, JSON.stringify({ dailyBudgetUsd: 10 }));
    const without = loadMcpConfig({ config: path });
    writeFileSync(
      path,
      JSON.stringify({ dailyBudgetUsd: 10, reportedSpendFile: '/srv/spend.json' }),
    );

    expect(loadMcpConfig({ config: path })).toEqual(without);
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Unknown keys in config file/);
  });

  it('loads the same config, budgets included, with or without a saved reportedSpend', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'budget-with-reported.json');
    const budgets = { sessionBudgetUsd: 2, dailyBudgetUsd: 10, weeklyBudgetUsd: 50 };
    writeFileSync(path, JSON.stringify(budgets));
    const without = loadMcpConfig({ config: path });
    writeFileSync(
      path,
      JSON.stringify({
        ...budgets,
        reportedSpend: [
          { periodKind: 'daily', amountUsd: 500, asOf: '2026-11-07T10:00:00.000Z' },
          { periodKind: 'weekly', amountUsd: 900, asOf: '2026-11-07T10:00:00.000Z' },
        ],
      }),
    );
    const withReported = loadMcpConfig({ config: path });

    expect(withReported).toEqual(without);
    expect(withReported).toMatchObject(budgets);
  });

  it.each([
    ['a negative amount', { periodKind: 'daily', amountUsd: -1, asOf: '2026-11-07T10:00:00Z' }],
    [
      'an amount over the limit',
      { periodKind: 'daily', amountUsd: 2e9, asOf: '2026-11-07T10:00:00Z' },
    ],
    ['an unknown period', { periodKind: 'monthly', amountUsd: 1, asOf: '2026-11-07T10:00:00Z' }],
    ['a bad timestamp', { periodKind: 'daily', amountUsd: 1, asOf: 'yesterday' }],
  ])(
    'rejects a reportedSpend entry with %s like any other invalid config field',
    (_name, entry) => {
      process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
      process.env.NEW_RELIC_ACCOUNT_ID = '12345';
      const path = resolve(tmpDir, 'bad-reported-spend.json');
      writeFileSync(path, JSON.stringify({ reportedSpend: [entry] }));
      expect(() => loadMcpConfig({ config: path })).toThrow(
        /Config file validation failed.*reportedSpend/,
      );
    },
  );

  it('does not warn for recognized keys in config file (task #22)', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'all-known.json');
    writeFileSync(
      path,
      JSON.stringify({
        licenseKey: 'test-key',
        accountId: '12345',
        mode: 'local',
        sessionBudgetUsd: 5,
      }),
    );
    loadMcpConfig({ config: path });
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Unknown keys in config file/);
  });

  it('accepts valid config file with all optional numeric fields', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const path = resolve(tmpDir, 'valid-numeric.json');
    writeFileSync(
      path,
      JSON.stringify({
        sessionBudgetUsd: 10.5,
        dailyBudgetUsd: 50,
        weeklyBudgetUsd: 300,
        port: 9847,
        harvestEventsMs: 5000,
        harvestMetricsMs: 60000,
      }),
    );
    const config = loadMcpConfig({ config: path });
    expect(config.sessionBudgetUsd).toBe(10.5);
    expect(config.dailyBudgetUsd).toBe(50);
    expect(config.weeklyBudgetUsd).toBe(300);
  });

  it('silently ignores missing config file without a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: resolve(tmpDir, 'nonexistent.json') });
    expect(config.licenseKey).toBe('test-key');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Failed to parse config file/);
  });

  it('harvest interval env vars override file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS = '10000';
    process.env.NEW_RELIC_AI_MCP_HARVEST_METRICS_MS = '120000';
    const configPath = writeConfigFile({
      harvestEventsMs: 1000,
      harvestMetricsMs: 30000,
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.events).toBe(10000);
    expect(config.harvestIntervalMs.metrics).toBe(120000);
  });

  it('proxyUpstreams defaults to empty array', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual([]);
  });

  it('proxyUpstreams loaded from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const upstreams = [
      { name: 'server-a', url: 'http://localhost:3000', transportType: 'http' },
      { name: 'server-b', command: 'node', args: ['server.js'], transportType: 'stdio' },
    ];
    const configPath = writeConfigFile({ proxyUpstreams: upstreams });
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual(upstreams);
  });

  it('proxyUpstreams from env var overrides config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const envUpstreams = [
      { name: 'env-server', url: 'http://localhost:4000', transportType: 'http' },
    ];
    process.env.NEW_RELIC_AI_MCP_PROXY_UPSTREAMS = JSON.stringify(envUpstreams);
    const configPath = writeConfigFile({
      proxyUpstreams: [
        { name: 'file-server', url: 'http://localhost:3000', transportType: 'http' },
      ],
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual(envUpstreams);
  });

  it('invalid proxyUpstreams env var falls back to file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PROXY_UPSTREAMS = 'not-json';
    const upstreams = [{ name: 'server-a', url: 'http://localhost:3000', transportType: 'http' }];
    const configPath = writeConfigFile({ proxyUpstreams: upstreams });
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual(upstreams);
  });

  it('non-array JSON in proxyUpstreams env var falls back to file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_PROXY_UPSTREAMS = JSON.stringify({ name: 'forgot-brackets' });
    const upstreams = [
      { name: 'file-server', url: 'http://localhost:3001', transportType: 'http' },
    ];
    const configPath = writeConfigFile({ proxyUpstreams: upstreams });
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual(upstreams);
  });

  it('filters out upstream entries missing required fields', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const upstreams = [
      { name: 'valid', url: 'http://localhost:3000', transportType: 'http' },
      { name: 'missing-type' },
      { transportType: 'http', url: 'http://localhost:3001' },
    ];
    const configPath = writeConfigFile({ proxyUpstreams: upstreams });
    const config = loadMcpConfig({ config: configPath });
    expect(config.proxyUpstreams).toEqual([
      { name: 'valid', url: 'http://localhost:3000', transportType: 'http' },
    ]);
  });

  // allowHeadlessInstall gates nr_observe_install_hooks
  it('allowHeadlessInstall defaults to false', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.allowHeadlessInstall).toBe(false);
  });

  it('allowHeadlessInstall=true set in the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({ allowHeadlessInstall: true }) });
    expect(config.allowHeadlessInstall).toBe(true);
  });

  it('NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL env var overrides the config file in both directions', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL = 'true';
    expect(
      loadMcpConfig({ config: writeConfigFile({ allowHeadlessInstall: false }) })
        .allowHeadlessInstall,
    ).toBe(true);

    process.env.NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL = 'false';
    expect(
      loadMcpConfig({ config: writeConfigFile({ allowHeadlessInstall: true }) })
        .allowHeadlessInstall,
    ).toBe(false);
  });

  // highSecurity mode
  it('highSecurity defaults to false', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(false);
  });

  it('pricingRefresh defaults to true', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.pricingRefresh).toBe(true);
  });

  it('pricingRefresh env var false disables it', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_PRICING_REFRESH = 'false';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.pricingRefresh).toBe(false);
  });

  it('pricingRefresh config-file key is honoured', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({ pricingRefresh: false }) });
    expect(config.pricingRefresh).toBe(false);
  });

  it('highSecurity forces pricingRefresh off even when env var says true', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
    process.env.NEW_RELIC_AI_PRICING_REFRESH = 'true';
    const config = loadMcpConfig({ config: writeConfigFile({ pricingRefresh: true }) });
    expect(config.pricingRefresh).toBe(false);
  });

  it('experimentalArtifacts defaults to false', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.experimentalArtifacts).toBe(false);
  });

  it('experimentalArtifacts env var true enables it', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_EXPERIMENTAL_ARTIFACTS = 'true';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.experimentalArtifacts).toBe(true);
  });

  it('experimentalArtifacts config-file key enables it', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const config = loadMcpConfig({ config: writeConfigFile({ experimentalArtifacts: true }) });
    expect(config.experimentalArtifacts).toBe(true);
  });

  it('highSecurity forces experimentalArtifacts off even when env var and file say true', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
    process.env.NEW_RELIC_AI_EXPERIMENTAL_ARTIFACTS = 'true';
    const config = loadMcpConfig({ config: writeConfigFile({ experimentalArtifacts: true }) });
    expect(config.experimentalArtifacts).toBe(false);
  });

  it('highSecurity=true set via env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(true);
  });

  it('highSecurity=true from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ highSecurity: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(true);
  });

  it('highSecurity forces recordContent to false even when env var says true', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
    process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(true);
    expect(config.recordContent).toBe(false);
  });

  it('highSecurity forces allowHeadlessInstall to false', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ highSecurity: true, allowHeadlessInstall: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.allowHeadlessInstall).toBe(false);
  });

  it('highSecurity env var overrides highSecurity=false in config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
    const configPath = writeConfigFile({ highSecurity: false, recordContent: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(true);
    expect(config.recordContent).toBe(false);
  });

  it('recordContent is respected when highSecurity is false', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.highSecurity).toBe(false);
    expect(config.recordContent).toBe(true);
  });
});

describe('companionMode', () => {
  it('defaults to false when unset', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.companionMode).toBe(false);
  });

  it('reads true from the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ companionMode: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.companionMode).toBe(true);
  });

  it('NR_AI_COMPANION_MODE=true overrides an absent file value', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_COMPANION_MODE = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.companionMode).toBe(true);
  });

  it('NR_AI_COMPANION_MODE=false overrides a true file value (env > file > default)', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_COMPANION_MODE = 'false';
    const configPath = writeConfigFile({ companionMode: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.companionMode).toBe(false);
  });
});

describe('findReceiverDoubleCount()', () => {
  const makeReceiverConfig = (
    otlp: Partial<McpServerConfig['otlp']> = {},
    companionMode = false,
  ): Pick<McpServerConfig, 'otlp' | 'companionMode'> => ({
    companionMode,
    otlp: {
      receiverEnabled: true,
      receiverPort: 4318,
      receiverBindAddress: '127.0.0.1',
      forwardEndpoint: 'https://otlp.nr-data.net',
      ...otlp,
    } as McpServerConfig['otlp'],
  });
  const makeClaudeEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    ...extra,
  });

  it('warns for receiver + New Relic forward + Claude export to the receiver', () => {
    expect(findReceiverDoubleCount(makeClaudeEnv(), makeReceiverConfig())).toEqual({ grpc: false });
  });

  it('treats a missing endpoint with the otlp exporter as the SDK default', () => {
    const env = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: undefined });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toEqual({ grpc: false });
  });

  it('flags the grpc protocol', () => {
    const env = makeClaudeEnv({ OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toEqual({ grpc: true });
  });

  it('uses the gRPC default port when no endpoint is set', () => {
    const env = makeClaudeEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
    });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
    expect(findReceiverDoubleCount(env, makeReceiverConfig({ receiverPort: 4317 }))).toEqual({
      grpc: true,
    });
  });

  it('prefers the metrics-specific endpoint and protocol over the general ones', () => {
    const env = makeClaudeEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4400',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:4318/v1/metrics',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
      OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
    });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toEqual({ grpc: false });
  });

  it('accepts an endpoint without a scheme and a multi-exporter list', () => {
    const env = makeClaudeEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: '127.0.0.1:4318',
      OTEL_METRICS_EXPORTER: 'console, otlp',
    });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toEqual({ grpc: false });
  });

  it('matches bracketed IPv6 loopback and the default https port', () => {
    const v6 = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://[::1]:4318' });
    expect(findReceiverDoubleCount(v6, makeReceiverConfig({ receiverBindAddress: '::1' }))).toEqual(
      { grpc: false },
    );
    const https = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://localhost' });
    expect(findReceiverDoubleCount(https, makeReceiverConfig({ receiverPort: 443 }))).toEqual({
      grpc: false,
    });
  });

  it('matches a loopback client against a wildcard bind and the bind address itself', () => {
    expect(
      findReceiverDoubleCount(
        makeClaudeEnv(),
        makeReceiverConfig({ receiverBindAddress: '0.0.0.0' }),
      ),
    ).toEqual({ grpc: false });
    const lan = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://10.0.0.5:4318' });
    expect(
      findReceiverDoubleCount(lan, makeReceiverConfig({ receiverBindAddress: '10.0.0.5' })),
    ).toEqual({ grpc: false });
  });

  it('does not warn for a loopback client when the receiver binds a non-loopback address', () => {
    const cfg = makeReceiverConfig({ receiverBindAddress: '10.0.0.5' });
    expect(findReceiverDoubleCount(makeClaudeEnv(), cfg)).toBeNull();
  });

  it('does not warn for a remote host on the receiver port', () => {
    const env = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.example.com:4318' });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
  });

  it('does not warn when the metrics exporter is not otlp', () => {
    const env = makeClaudeEnv({ OTEL_METRICS_EXPORTER: 'prometheus' });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
  });

  it('does not warn when the endpoint is not a parseable URL', () => {
    const env = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://' });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
  });

  it('does not warn for a non-New Relic forward', () => {
    const cfg = makeReceiverConfig({ forwardEndpoint: 'https://api.honeycomb.io' });
    expect(findReceiverDoubleCount(makeClaudeEnv(), cfg)).toBeNull();
  });

  it('does not warn when the receiver is disabled', () => {
    const cfg = makeReceiverConfig({ receiverEnabled: false });
    expect(findReceiverDoubleCount(makeClaudeEnv(), cfg)).toBeNull();
  });

  it('does not warn when companion mode is already on', () => {
    expect(findReceiverDoubleCount(makeClaudeEnv(), makeReceiverConfig({}, true))).toBeNull();
  });

  it('does not warn when Claude Code exports to a different port', () => {
    const env = makeClaudeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4400' });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
  });

  it('does not warn when Claude Code telemetry is off', () => {
    const env = makeClaudeEnv({ CLAUDE_CODE_ENABLE_TELEMETRY: undefined });
    expect(findReceiverDoubleCount(env, makeReceiverConfig())).toBeNull();
  });
});

describe('redactSensitive()', () => {
  it('redacts API_KEY=value patterns', () => {
    const input = 'some config API_KEY=sk-abc123 and more';
    const result = redactSensitive(input);
    expect(result).toBe('some config [REDACTED] and more');
    expect(result).not.toContain('sk-abc123');
  });

  it('redacts SECRET=value patterns', () => {
    const input = 'SECRET=mysecretvalue';
    const result = redactSensitive(input);
    expect(result).toBe('[REDACTED]');
  });

  it('redacts TOKEN=value patterns', () => {
    const input = 'header TOKEN: bearer-xyz-123';
    const result = redactSensitive(input);
    expect(result).not.toContain('bearer-xyz-123');
  });

  it('redacts GitHub personal access tokens', () => {
    const input = 'auth: ghp_abc123def456ghi789jklmnopqr';
    const result = redactSensitive(input);
    expect(result).not.toContain('ghp_abc123def456ghi789jklmnopqr');
  });

  it('redacts GitHub App installation tokens', () => {
    const input = 'token: ghs_16c7e42f292c6912191abc123def456';
    const result = redactSensitive(input);
    expect(result).not.toContain('ghs_16c7e42f292c6912191abc123def456');
  });

  it('redacts Bearer tokens (JWT format)', () => {
    const input = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig';
    const result = redactSensitive(input);
    // JWT pattern should catch the dots, not the Bearer pattern with bounded chars
    expect(result).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('redacts Bearer tokens (alphanumeric format)', () => {
    const input = 'Authorization: Bearer abc123def456ghi789jklmnopqrstuvwxyz01';
    const result = redactSensitive(input);
    expect(result).not.toContain('abc123def456ghi789jklmnopqrstuvwxyz01');
  });

  it('redacts OpenAI-style API keys', () => {
    const input = 'key: sk-proj-abc123def456789012345678';
    const result = redactSensitive(input);
    expect(result).not.toContain('sk-proj-abc123def456789012345678');
  });

  it('redacts Stripe live keys', () => {
    const input = 'stripe_key: sk_live_51H7mVA1234567890abcdefghijklmn';
    const result = redactSensitive(input);
    expect(result).not.toContain('sk_live_51H7mVA1234567890abcdefghijklmn');
  });

  it('redacts Stripe test keys', () => {
    const input = 'stripe_key: sk_test_51H7mVA1234567890abcdefghijklmn';
    const result = redactSensitive(input);
    expect(result).not.toContain('sk_test_51H7mVA1234567890abcdefghijklmn');
  });

  it('redacts Stripe restricted keys', () => {
    const input = 'stripe_key: rk_live_51H7mVA1234567890abcdefghijklmn';
    const result = redactSensitive(input);
    expect(result).not.toContain('rk_live_51H7mVA1234567890abcdefghijklmn');
  });

  it('redacts PyPI tokens', () => {
    const input = 'pypi_token: pypi-AgEIcHlwLm9yZzoxMjM0NTY3ODkwYWJjZGVmZ2hpams';
    const result = redactSensitive(input);
    expect(result).not.toContain('pypi-AgEIcHlwLm9yZzoxMjM0NTY3ODkwYWJjZGVmZ2hpams');
  });

  it('redacts Hugging Face tokens', () => {
    const input = 'hf_token: hf_abcdefghijklmnopqrstuvwxyz01234567';
    const result = redactSensitive(input);
    expect(result).not.toContain('hf_abcdefghijklmnopqrstuvwxyz01234567');
  });

  it('redacts PostgreSQL connection strings with credentials', () => {
    const input = 'db: postgres://admin:secretpassword@db.example.com/mydb';
    const result = redactSensitive(input);
    expect(result).not.toContain('admin:secretpassword');
  });

  it('redacts MongoDB connection strings with credentials', () => {
    const input = 'db: mongodb://user:password@cluster.mongodb.net/db';
    const result = redactSensitive(input);
    expect(result).not.toContain('user:password');
  });

  it('redacts MongoDB+srv connection strings with credentials', () => {
    const input = 'db: mongodb+srv://admin:mypassword123@cluster.mongodb.net/db';
    const result = redactSensitive(input);
    expect(result).not.toContain('admin:mypassword123');
  });

  it('redacts MySQL connection strings with credentials', () => {
    const input = 'db: mysql://root:rootpass@localhost/db';
    const result = redactSensitive(input);
    expect(result).not.toContain('root:rootpass');
  });

  it('redacts Redis connection strings with credentials', () => {
    const input = 'db: redis://admin:redispass@redis.example.com';
    const result = redactSensitive(input);
    expect(result).not.toContain('admin:redispass');
  });

  it('redacts HTTP basic-auth credentials in URLs', () => {
    const input = 'url: http://user:password@api.example.com/endpoint';
    const result = redactSensitive(input);
    expect(result).not.toContain('user:password');
  });

  it('redacts HTTPS basic-auth credentials in URLs', () => {
    const input = 'url: https://admin:secretpass@secure.example.com/api';
    const result = redactSensitive(input);
    expect(result).not.toContain('admin:secretpass');
  });

  it('redacts Twilio Account SID', () => {
    const input = 'twilio_sid: ACa1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const result = redactSensitive(input);
    expect(result).not.toContain('ACa1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6');
  });

  it('redacts Twilio API key', () => {
    const input = 'twilio_key: SK1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
    const result = redactSensitive(input);
    expect(result).not.toContain('SK1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d');
  });

  it('redacts PEM private keys', () => {
    const input =
      'data -----BEGIN RSA PRIVATE KEY-----\nMIIE...base64...\n-----END RSA PRIVATE KEY----- end';
    const result = redactSensitive(input);
    expect(result).not.toContain('MIIE');
    expect(result).toContain('[REDACTED]');
  });

  it('does not over-redact special characters after tokens', () => {
    const input = 'github_auth: ghp_abc123defghijklmnopqrstuvwxyz1234@example.com';
    const result = redactSensitive(input);
    // Token part is redacted, but @example.com should be preserved
    expect(result).toContain('@example.com');
    expect(result).toContain('[REDACTED]');
  });

  it('stops redaction at non-matching characters', () => {
    const input = 'credential: sk-proj-abc123defghijklmnopqrstuvwxyz123/path/to/file';
    const result = redactSensitive(input);
    // Token is redacted, but /path/to/file should remain
    expect(result).toContain('/path/to/file');
  });

  it('does not consume unbounded characters beyond 200', () => {
    const input = 'github_key: ghp_' + 'a'.repeat(250);
    const result = redactSensitive(input);
    // Only up to 200 characters after ghp_ should be redacted
    // The test verifies that we don't consume everything with unbounded \S+
    expect(result).toContain('[REDACTED]');
    const afterRedaction = result.split('[REDACTED]')[1];
    expect(afterRedaction.length).toBeGreaterThan(0);
    expect(afterRedaction).toContain('aaa');
  });

  it('redacts Azure SAS token with sv parameter', () => {
    const input =
      'url: https://storage.blob.core.windows.net/container/blob?sv=2021-06-08&ss=bfqt&srt=sco&sig=abcdef123456';
    const result = redactSensitive(input);
    expect(result).not.toContain('sv=2021-06-08');
    expect(result).not.toContain('sig=abcdef123456');
  });

  it('redacts Azure SAS token with se parameter', () => {
    const input =
      'url: https://storage.blob.core.windows.net?se=2021-12-31T23:59:59Z&sig=token123456789';
    const result = redactSensitive(input);
    expect(result).not.toContain('se=2021-12-31T23:59:59Z');
    expect(result).not.toContain('sig=token123456789');
  });

  it('redacts Azure SAS token with sp parameter', () => {
    const input =
      'url: https://storage.blob.core.windows.net/blob?sp=racwd&sig=secrettoken123456789';
    const result = redactSensitive(input);
    expect(result).not.toContain('sp=racwd');
    expect(result).not.toContain('sig=secrettoken123456789');
  });

  it('redacts Vercel tokens', () => {
    const input = 'vercel_token: vercel_abc123def456ghi789jklmnopqrstuvwxyz012345';
    const result = redactSensitive(input);
    expect(result).not.toContain('vercel_abc123def456ghi789jklmnopqrstuvwxyz012345');
  });

  it('redacts Heroku tokens', () => {
    const input = 'heroku_key: heroku_abc123def456ghi789jklmnopqrstuvwxyz012345';
    const result = redactSensitive(input);
    expect(result).not.toContain('heroku_abc123def456ghi789jklmnopqrstuvwxyz012345');
  });

  it('redacts Datadog tokens', () => {
    const input = 'dd_token: dd_abc123def456ghi789jklmnopqrstuvwxyz01234567';
    const result = redactSensitive(input);
    expect(result).not.toContain('dd_abc123def456ghi789jklmnopqrstuvwxyz01234567');
  });

  it('redacts PagerDuty tokens', () => {
    const input = 'pagerduty_key: pk_abc123def456ghi789jklmnopqrstuvwxyz01234567';
    const result = redactSensitive(input);
    expect(result).not.toContain('pk_abc123def456ghi789jklmnopqrstuvwxyz01234567');
  });

  it('accepts custom patterns', () => {
    const input = 'foo=bar baz=qux';
    const result = redactSensitive(input, [/foo=\S+/g]);
    expect(result).toBe('[REDACTED] baz=qux');
  });

  it('returns original string when no patterns match', () => {
    const input = 'just a normal string with no secrets';
    const result = redactSensitive(input);
    expect(result).toBe(input);
  });

  it('handles multiple matches in one string', () => {
    const input = 'API_KEY=first SECRET=second PASSWORD=third';
    const result = redactSensitive(input);
    expect(result).not.toContain('first');
    expect(result).not.toContain('second');
    expect(result).not.toContain('third');
  });

  it('redacts AWS access key IDs', () => {
    const input = 'key: AKIAIOSFODNN7EXAMPLE and more';
    const result = redactSensitive(input);
    expect(result).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result).toContain('[REDACTED]');
  });

  it('redacts Google API keys', () => {
    // AIzaSy (6) + exactly 33 chars = 39 char key
    const input = 'apiKey: AIzaSyDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
    const result = redactSensitive(input);
    expect(result).not.toContain('AIzaSy');
    expect(result).toContain('[REDACTED]');
  });

  it('redacts bare JWT tokens', () => {
    const input =
      'token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const result = redactSensitive(input);
    expect(result).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(result).toContain('[REDACTED]');
  });

  it('redacts npm auth tokens', () => {
    const input = 'npm_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
    const result = redactSensitive(input);
    expect(result).not.toContain('npm_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij');
    expect(result).toContain('[REDACTED]');
  });

  it('redacts GitLab personal access tokens, legacy and routable', () => {
    const inputs = ['glpat-ABCDEFGHIJKLMNOPQRST', 'glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ0.01.abcdefghi'];
    for (const token of inputs) {
      const result = redactSensitive(`remote: https://oauth2:${token}@gitlab.com/g/p.git`);
      expect(result).not.toContain(token);
      expect(result).not.toContain('ABCDEFGHIJ');
    }
  });

  it('leaves a short glpat- lookalike alone', () => {
    expect(redactSensitive('glpat-short')).toBe('glpat-short');
  });

  it('redacts sk- keys wherever they appear', () => {
    const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const input of [key, `key=${key}`, `"${key}"`, `my-${key}`]) {
      expect(redactSensitive(input)).not.toContain('ABCDEFGHIJ');
    }
  });

  // The collector redacts tool input and output after JSON.stringify, and terminal
  // output carries colour codes, so a token often follows a letter or digit.
  // Fixtures are joined at runtime so secret scanning doesn't read them as live tokens.
  describe.each([
    ['ghp_', 'ghp_Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5'],
    ['github_pat_', 'github_pat_11ABZq7Xw9cdEFghIJklMNopQRstUV'],
    ['sk-proj-', 'sk-proj-Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
    ['sk-ant-', 'sk-ant-api03-Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3'],
    ['xoxb-', ['xoxb', '1234567890', '0987654321', 'Zq7Xw9abcdEFGHijklMNOP'].join('-')],
    ['Bearer', 'Bearer Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2'],
  ])('a %s token right after a letter or digit', (_prefix, token) => {
    it.each([
      ['a JSON-escaped line break', JSON.stringify({ stdout: `done\n${token}\n` })],
      ['a JSON-escaped tab', JSON.stringify({ stdout: `KEY\t${token}` })],
      ['a JSON \\u escape', JSON.stringify({ stdout: `\u0007${token}` })],
      ['an ANSI colour code', `\u001b[32m${token}\u001b[0m`],
      ['percent-encoded userinfo', `https://x-access-token%3A${token}@github.com/o/r.git`],
    ])('is redacted after %s', (_context, input) => {
      expect(input).toContain('Zq7Xw9');
      expect(redactSensitive(input)).not.toContain('Zq7Xw9');
    });
  });

  it('redacts all Slack token types', () => {
    const inputs = [
      'xoxa-123-456-789-abc',
      'xoxb-123-456-789-abc',
      'xoxp-123-456-789-abc',
      'xoxr-123-456-789-abc',
    ];
    for (const input of inputs) {
      const result = redactSensitive(input);
      expect(result).not.toContain(input);
      expect(result).toContain('[REDACTED]');
    }
  });

  // ReDoS protection
  it('truncates input over 1 MB before applying patterns', () => {
    const overLimit = 'A'.repeat(1_048_577);
    const result = redactSensitive(overLimit);
    expect(result.length).toBeLessThanOrEqual(1_048_576);
  });

  it('still redacts secrets that appear within the first 1 MB of a large input', () => {
    const secret = 'sk-secretvalue1234567890abcdef';
    const padding = 'x'.repeat(100_000);
    const result = redactSensitive(`${padding} ${secret} ${padding}`);
    expect(result).not.toContain(secret);
  });

  it('does not match an unterminated PEM block — bounded pattern prevents ReDoS', () => {
    const input = '-----BEGIN RSA PRIVATE KEY-----' + 'A'.repeat(200);
    const result = redactSensitive(input);
    expect(result).toBe(input);
  });
});

describe('sanitizeDeveloper()', () => {
  it('strips ASCII control characters', () => {
    expect(sanitizeDeveloper('alice\x00bob')).toBe('alicebob');
    expect(sanitizeDeveloper('user\x1fname')).toBe('username');
    expect(sanitizeDeveloper('name\x7f!')).toBe('name!');
  });

  it('trims leading and trailing whitespace', () => {
    expect(sanitizeDeveloper('  alice  ')).toBe('alice');
    expect(sanitizeDeveloper('\t bob \n')).toBe('bob');
  });

  it('truncates to 128 characters', () => {
    const long = 'a'.repeat(200);
    expect(sanitizeDeveloper(long)).toBe('a'.repeat(128));
  });

  it('returns "unknown" for an empty string', () => {
    expect(sanitizeDeveloper('')).toBe('unknown');
  });

  it('returns "unknown" for a control-character-only string', () => {
    expect(sanitizeDeveloper('\x00\x01\x02\x1f\x7f')).toBe('unknown');
  });

  it('leaves normal names unchanged', () => {
    expect(sanitizeDeveloper('alice')).toBe('alice');
    expect(sanitizeDeveloper('John Doe')).toBe('John Doe');
  });
});

describe('budget fields', () => {
  it('budget fields default to null when not configured', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.sessionBudgetUsd).toBeNull();
    expect(config.dailyBudgetUsd).toBeNull();
    expect(config.weeklyBudgetUsd).toBeNull();
  });

  it('loads sessionBudgetUsd from env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_SESSION_BUDGET_USD = '5.00';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.sessionBudgetUsd).toBe(5.0);
  });

  it('loads dailyBudgetUsd from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dailyBudgetUsd: 20 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dailyBudgetUsd).toBe(20);
  });

  it('env var overrides config file for budget fields', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_WEEKLY_BUDGET_USD = '100';
    const configPath = writeConfigFile({ weeklyBudgetUsd: 50 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.weeklyBudgetUsd).toBe(100);
  });

  it('handles decimal budget values', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_SESSION_BUDGET_USD = '12.50';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.sessionBudgetUsd).toBe(12.5);
  });

  it('treats invalid (non-numeric) budget env var as null', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_SESSION_BUDGET_USD = 'abc';
    process.env.NEW_RELIC_AI_DAILY_BUDGET_USD = 'NaN';
    process.env.NEW_RELIC_AI_WEEKLY_BUDGET_USD = '-5';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.sessionBudgetUsd).toBeNull();
    expect(config.dailyBudgetUsd).toBeNull();
    expect(config.weeklyBudgetUsd).toBeNull();
  });

  it('rejects a negative dailyBudgetUsd from the config file and logs a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dailyBudgetUsd: -5 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dailyBudgetUsd).toBeNull();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/dailyBudgetUsd/);
    expect(stderrOutput).toMatch(/positive number/);
  });

  it('rejects a zero sessionBudgetUsd from the config file and logs a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ sessionBudgetUsd: 0 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.sessionBudgetUsd).toBeNull();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/sessionBudgetUsd/);
    expect(stderrOutput).toMatch(/positive number/);
  });

  it('rejects a negative weeklyBudgetUsd from the config file and logs a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ weeklyBudgetUsd: -100 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.weeklyBudgetUsd).toBeNull();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/weeklyBudgetUsd/);
    expect(stderrOutput).toMatch(/positive number/);
  });
});

describe('costRateMultiplier / dataResidencyPremium', () => {
  it('default to null / false when not configured', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBeNull();
    expect(config.dataResidencyPremium).toBe(false);
  });

  it('loads costRateMultiplier from the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ costRateMultiplier: 0.85 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBe(0.85);
  });

  it('loads costRateMultiplier from the env var, overriding the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_COST_RATE_MULTIPLIER = '0.5';
    const configPath = writeConfigFile({ costRateMultiplier: 0.85 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBe(0.5);
  });

  it('rejects a costRateMultiplier above 1 from the config file and logs a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ costRateMultiplier: 1.5 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBeNull();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/costRateMultiplier/);
  });

  it('rejects a zero or negative costRateMultiplier from the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ costRateMultiplier: 0 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBeNull();
  });

  it('treats an out-of-range costRateMultiplier env var as unset (falls back to the config file)', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_COST_RATE_MULTIPLIER = '2';
    const configPath = writeConfigFile({ costRateMultiplier: 0.9 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.costRateMultiplier).toBe(0.9);
  });

  it('loads dataResidencyPremium from the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dataResidencyPremium: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dataResidencyPremium).toBe(true);
  });

  it('loads dataResidencyPremium from the env var, overriding the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_DATA_RESIDENCY_PREMIUM = 'false';
    const configPath = writeConfigFile({ dataResidencyPremium: true });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dataResidencyPremium).toBe(false);
  });
});

describe('removed digestSchedule key', () => {
  it('loads a config file that still contains digestSchedule, without the field', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ digestSchedule: '0 8 * * 2', retainSessionsDays: 30 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(30);
    expect(config).not.toHaveProperty('digestSchedule');
  });

  it('still loads when the removed digestSchedule key holds a non-string value', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ digestSchedule: 42, retainSessionsDays: 30 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(30);
  });
});

describe('retainSessionsDays', () => {
  it('defaults to 90 when neither env var nor config file key is set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(90);
  });

  it('stays disabled (null) when the config file explicitly sets it to null', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ retainSessionsDays: null });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBeNull();
  });

  it('loads a numeric value from the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ retainSessionsDays: 30 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(30);
  });

  it('env var overrides the config file value', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_RETAIN_SESSIONS_DAYS = '14';
    const configPath = writeConfigFile({ retainSessionsDays: 30 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(14);
  });

  it('rejects a negative config-file value, falls back to the default, and logs a warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ retainSessionsDays: -30 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBe(90);
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/retainSessionsDays/);
    expect(stderrOutput).toMatch(/positive number/);
  });

  it('does NOT warn when explicitly disabled via null', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ retainSessionsDays: null });
    const config = loadMcpConfig({ config: configPath });
    expect(config.retainSessionsDays).toBeNull();
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/retainSessionsDays/);
  });
});

describe('retentionPolicy presets', () => {
  function loadRetention(
    file: Record<string, unknown>,
    env: Record<string, string> = {},
  ): number | null {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    const configPath = writeConfigFile(file);
    return loadMcpConfig({ config: configPath }).retainSessionsDays;
  }

  function stderrText(): string {
    return stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  it.each([
    ['default', 90],
    ['gdpr-minimisation', 30],
    ['soc2-audit', 365],
    ['hipaa-audit', 2190],
    ['minimal', 7],
  ])('file retentionPolicy "%s" resolves to %i days', (policy, days) => {
    expect(loadRetention({ retentionPolicy: policy })).toBe(days);
  });

  it('matches preset names ignoring case and surrounding spaces', () => {
    expect(loadRetention({ retentionPolicy: 'Hipaa-Audit' })).toBe(2190);
    expect(loadRetention({}, { NEW_RELIC_AI_RETENTION_POLICY: ' HIPAA-audit ' })).toBe(2190);
  });

  it('env NEW_RELIC_AI_RETENTION_POLICY resolves a preset when no days are set', () => {
    expect(loadRetention({}, { NEW_RELIC_AI_RETENTION_POLICY: 'minimal' })).toBe(7);
  });

  it('env days beat an env policy', () => {
    expect(
      loadRetention(
        {},
        { NEW_RELIC_AI_RETAIN_SESSIONS_DAYS: '14', NEW_RELIC_AI_RETENTION_POLICY: 'minimal' },
      ),
    ).toBe(14);
  });

  it('env policy beats file days', () => {
    expect(
      loadRetention({ retainSessionsDays: 30 }, { NEW_RELIC_AI_RETENTION_POLICY: 'minimal' }),
    ).toBe(7);
  });

  it('env policy beats a file null (env outranks file at every level)', () => {
    expect(
      loadRetention({ retainSessionsDays: null }, { NEW_RELIC_AI_RETENTION_POLICY: 'minimal' }),
    ).toBe(7);
  });

  it('file days beat a file policy at the same level', () => {
    expect(loadRetention({ retainSessionsDays: 30, retentionPolicy: 'soc2-audit' })).toBe(30);
  });

  it('file null beats a file policy and keeps retention disabled', () => {
    expect(loadRetention({ retainSessionsDays: null, retentionPolicy: 'soc2-audit' })).toBeNull();
  });

  it('an invalid file day count falls through to the file policy', () => {
    expect(loadRetention({ retainSessionsDays: -30, retentionPolicy: 'minimal' })).toBe(7);
  });

  it('an unknown env policy logs a warning and falls through to the file policy', () => {
    const days = loadRetention(
      { retentionPolicy: 'minimal' },
      { NEW_RELIC_AI_RETENTION_POLICY: 'soc2' },
    );
    expect(days).toBe(7);
    expect(stderrText()).toMatch(/Unknown retention policy/);
    expect(stderrText()).toMatch(/"source":"NEW_RELIC_AI_RETENTION_POLICY"/);
    expect(stderrText()).toMatch(/"value":"soc2"/);
  });

  it('an unknown file policy logs a warning and falls through to the default', () => {
    expect(loadRetention({ retentionPolicy: 'gdpr' })).toBe(90);
    expect(stderrText()).toMatch(/"source":"retentionPolicy"/);
    expect(stderrText()).toMatch(/"value":"gdpr"/);
  });

  it('an unknown env policy with no file policy falls through to the default without throwing', () => {
    expect(loadRetention({}, { NEW_RELIC_AI_RETENTION_POLICY: 'bogus' })).toBe(90);
  });

  it('an Object.prototype key is not a preset name', () => {
    expect(loadRetention({ retentionPolicy: 'constructor' })).toBe(90);
    expect(stderrText()).toMatch(/"value":"constructor"/);
  });

  it('the default is unchanged when no level sets retention', () => {
    expect(loadRetention({})).toBe(90);
  });
});

describe('numeric bounds clamping', () => {
  it('clamps a config-file harvestEventsMs below the minimum bound', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ harvestEventsMs: 1 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.events).toBe(100);
  });

  it('clamps a config-file harvestMetricsMs above the maximum bound', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ harvestMetricsMs: 999_999_999 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.harvestIntervalMs.metrics).toBe(3_600_000);
  });

  it('clamps a config-file otlpReceiverPort above the maximum bound', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ otlpReceiverPort: 999_999 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.receiverPort).toBe(65535);
  });

  it('clamps a CLI port value below the minimum bound', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath, port: -5 });
    expect(config.port).toBe(1);
  });

  it('clamps a CLI port value above the maximum bound', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath, port: 999_999 });
    expect(config.port).toBe(65535);
  });
});

describe('configVersion', () => {
  it('defaults to 1 when not set in the config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.configVersion).toBe(1);
  });

  it('passes through an explicit config-file value', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ configVersion: 2 });
    const config = loadMcpConfig({ config: configPath });
    expect(config.configVersion).toBe(2);
  });
});

describe('redactIdentifier()', () => {
  it.each([
    'acme/risk-assessment-pipeline-v2',
    'acme/task-scheduler-service-api',
    'disk-usage-report-generator-v1',
    'pallets/flask-sqlalchemy-integration',
    'acme/kiosk-management-dashboard-app',
    'https://github.com/acme/helpdesk-ticketing-system-backend.git',
    'newrelic-experimental/preflight',
  ])('leaves an ordinary name alone: %s', (name) => {
    expect(redactIdentifier(name)).toBe(name);
  });

  it.each([
    ['glpat-ABCDEFGHIJKLMNOPQRST/widgets', '[REDACTED]/widgets'],
    ['acme/ghp_Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5', 'acme/[REDACTED]'],
    [
      'https://gitlab.com/sk-Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3/widgets.git',
      'https://gitlab.com/[REDACTED]/widgets.git',
    ],
  ])('redacts a token used as a path segment: %s', (value, expected) => {
    expect(redactIdentifier(value)).toBe(expected);
  });

  it('still finds a token later in a span it skipped', () => {
    // `sk-ghp_…` starts after the `i` of "risk" and is skipped; the scan resumes and
    // the ghp_ token after the hyphen is redacted.
    expect(redactIdentifier('acme/risk-ghp_Zq7Xw9a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5')).toBe(
      'acme/risk-[REDACTED]',
    );
  });
});

describe('developer sanitization via loadMcpConfig()', () => {
  it('strips control characters from NEW_RELIC_AI_MCP_DEVELOPER env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_DEVELOPER = 'alice\x00\x1f';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('alice');
  });

  it('truncates a developer name over 64 chars from env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_MCP_DEVELOPER = 'a'.repeat(200);
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('a'.repeat(64));
  });

  it('strips control characters from developer in config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.USER = 'ignored';
    const configPath = writeConfigFile({ developer: 'bob\x0d\x0a' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('bob');
  });

  it('strips control characters from $USER env var path', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.USER = 'charlie\x07';
    delete process.env.NEW_RELIC_AI_MCP_DEVELOPER;
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.developer).toBe('charlie');
  });

  it('teamId loaded from NEW_RELIC_AI_TEAM_ID env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_TEAM_ID = 'my-team';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.teamId).toBe('my-team');
  });

  it('teamId defaults to null when not set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.teamId).toBeNull();
  });

  it.each([
    ['env var', 'env'],
    ['config file', 'file'],
  ])('redacts a token in a projectId from the %s', (_label, source) => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const leaky = 'glpat-ABCDEFGHIJKLMNOPQRST/widgets';
    let configPath: string | undefined;
    if (source === 'env') process.env.NEW_RELIC_AI_PROJECT_ID = leaky;
    else configPath = writeConfigFile({ projectId: leaky });
    const config = loadMcpConfig(configPath ? { config: configPath } : {});
    expect(config.projectId).toBe('[REDACTED]/widgets');
  });

  it('keeps an ordinary projectId that contains "sk-" intact', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_PROJECT_ID = 'acme/risk-assessment-pipeline-v2';
    expect(loadMcpConfig({}).projectId).toBe('acme/risk-assessment-pipeline-v2');
  });

  it('projectId uses config file value when no env var set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ projectId: 'myorg/myrepo' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.projectId).toBe('myorg/myrepo');
  });

  it('projectId is null when git remote throws', () => {
    const origDir = process.cwd();
    try {
      process.chdir(tmpDir); // non-git directory → git remote get-url origin throws
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
      process.env.NEW_RELIC_ACCOUNT_ID = '12345';
      const configPath = writeConfigFile({});
      const config = loadMcpConfig({ config: configPath });
      expect(config.projectId).toBeNull();
    } finally {
      process.chdir(origDir);
    }
  });

  it('repoUrl uses config file value when no env var set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({
      projectId: 'myorg/myrepo',
      repoUrl: 'https://example.test/x',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.repoUrl).toBe('https://example.test/x');
  });

  it('repoUrl opt-out is independent of projectId — an explicit projectId: null does not disable it', () => {
    const origDir = process.cwd();
    try {
      // Non-git cwd → projectId inference returns null. Prior behavior coupled
      // repoUrl's opt-out to that resolved value; it's now a dedicated toggle
      // (repoUrlEnabled), so an explicit repoUrl value still comes through.
      process.chdir(tmpDir);
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
      process.env.NEW_RELIC_ACCOUNT_ID = '12345';
      const configPath = writeConfigFile({ projectId: null, repoUrl: 'https://example.test/x' });
      const config = loadMcpConfig({ config: configPath });
      expect(config.projectId).toBeNull();
      expect(config.repoUrl).toBe('https://example.test/x');
      expect(config.repoUrlEnabled).toBe(true);
    } finally {
      process.chdir(origDir);
    }
  });

  it('repoUrlEnabled: false disables repoUrl independent of projectId', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({
      projectId: 'myorg/myrepo',
      repoUrl: 'https://example.test/x',
      repoUrlEnabled: false,
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.projectId).toBe('myorg/myrepo');
    expect(config.repoUrlEnabled).toBe(false);
    expect(config.repoUrl).toBeNull();
  });

  it('NEW_RELIC_AI_REPO_URL_ENABLED=false disables repoUrl via env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_REPO_URL_ENABLED = 'false';
    const configPath = writeConfigFile({ repoUrl: 'https://example.test/x' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.repoUrlEnabled).toBe(false);
    expect(config.repoUrl).toBeNull();
  });

  it('strips embedded credentials from an explicit repoUrl config-file value', () => {
    // Redaction must not be limited to the git-remote-inferred path — a value
    // pasted straight from an authenticated `git remote -v` is just as
    // sensitive when set explicitly.
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({
      repoUrl: 'https://someuser:ghp_faketoken1234567890abcd@github.com/org/repo.git',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.repoUrl).not.toBeNull();
    expect(config.repoUrl).not.toContain('ghp_faketoken1234567890abcd');
    expect(config.repoUrl).not.toContain('someuser:');
    expect(config.repoUrl).toBe('https://github.com/org/repo.git');
  });

  it('strips embedded credentials from an explicit NEW_RELIC_AI_REPO_URL env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_REPO_URL =
      'https://someuser:ghp_faketoken1234567890abcd@github.com/org/repo.git';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.repoUrl).not.toBeNull();
    expect(config.repoUrl).not.toContain('ghp_faketoken1234567890abcd');
    expect(config.repoUrl).not.toContain('someuser:');
    expect(config.repoUrl).toBe('https://github.com/org/repo.git');
  });

  it('strips a username-only token that no redaction pattern recognizes', () => {
    // A GitLab/Bitbucket token used as the https username has no `user:pass`
    // shape and no known prefix, so redactSensitive alone let it through.
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_REPO_URL = 'https://opaquetoken123@gitlab.example.com/org/repo.git';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.repoUrl).toBe('https://gitlab.example.com/org/repo.git');
  });

  it('strips a token from a git+https remote', () => {
    // The `repository.url` shape in package.json. Only ssh-family schemes keep
    // a userinfo login name; every other scheme loses the whole userinfo.
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_REPO_URL =
      'git+https://opaquetoken123@gitlab.example.com/org/repo.git';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.repoUrl).toBe('git+https://gitlab.example.com/org/repo.git');
  });

  it('strips a password containing an unencoded slash', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_REPO_URL = 'https://user:pa/ss@github.com/acme/widgets.git';
    const config = loadMcpConfig({ config: writeConfigFile({}) });
    expect(config.repoUrl).toBe('https://github.com/acme/widgets.git');
  });

  it('repoUrl strips embedded credentials from an inferred git remote', () => {
    const origDir = process.cwd();
    // A dedicated mkdtemp dir, not the shared per-test `tmpDir`, since this
    // test mutates real git state (init + remote add).
    const gitDir = mkdtempSync(resolve(tmpdir(), 'nr-mcp-test-repo-'));
    // GIT_DIR/GIT_WORK_TREE (set by git for hook subprocesses, e.g. this
    // process running under husky's pre-push) override `cwd`, silently
    // redirecting `git init`/`git remote add` to the real repo instead of
    // gitDir — which is exactly what made this test flake only when run via
    // `git push`, never via a direct `npm test`. See config.ts's
    // getGitRemoteUrl() and local-session-aggregator.ts's GIT_OPTS for the
    // same guard.
    const gitEnv = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
    try {
      execSync('git init', { cwd: gitDir, env: gitEnv });
      execSync(
        'git remote add origin https://someuser:ghp_faketoken1234567890abcd@github.com/org/repo.git',
        { cwd: gitDir, env: gitEnv },
      );
      process.chdir(gitDir);
      process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
      process.env.NEW_RELIC_ACCOUNT_ID = '12345';
      const configPath = writeConfigFile({});
      const config = loadMcpConfig({ config: configPath });
      expect(config.repoUrl).not.toBeNull();
      expect(config.repoUrl).not.toContain('ghp_faketoken1234567890abcd');
      expect(config.repoUrl).not.toContain('someuser:');
      expect(config.repoUrl).toBe('https://github.com/org/repo.git');
      expect(config.projectId).toBe('org/repo');
    } finally {
      process.chdir(origDir);
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it.each(['git@git.corp.internal:widgets.git', 'ssh://git@git.corp.internal:29418/widgets'])(
    'keeps the git host of the one-segment remote %s out of projectId when repoUrl is off',
    (remote) => {
      const origDir = process.cwd();
      const gitDir = mkdtempSync(resolve(tmpdir(), 'nr-mcp-test-repo-'));
      // See the previous test for why GIT_DIR/GIT_WORK_TREE are cleared.
      const gitEnv = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
      try {
        execSync('git init', { cwd: gitDir, env: gitEnv });
        execSync(`git remote add origin ${remote}`, { cwd: gitDir, env: gitEnv });
        process.chdir(gitDir);
        process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
        process.env.NEW_RELIC_ACCOUNT_ID = '12345';
        const config = loadMcpConfig({ config: writeConfigFile({ repoUrlEnabled: false }) });
        expect(config.repoUrl).toBeNull();
        expect(config.projectId).toBe('widgets');
        expect(JSON.stringify(config)).not.toContain('corp.internal');
      } finally {
        process.chdir(origDir);
        rmSync(gitDir, { recursive: true, force: true });
      }
    },
  );

  it('keeps git stderr off the terminal when loaded outside a git repo', () => {
    // git writes "fatal: not a git repository" straight to the inherited fd 2,
    // past any process.stderr.write mock, so only a child process can see it.
    const outsideRepo = mkdtempSync(resolve(tmpdir(), 'nr-mcp-test-norepo-'));
    try {
      const configPath = resolve(outsideRepo, 'config.json');
      writeFileSync(configPath, JSON.stringify({ mode: 'local' }));
      const script = `
        const { loadMcpConfig } = await import(${JSON.stringify(resolve(process.cwd(), 'src/config.ts'))});
        process.chdir(${JSON.stringify(outsideRepo)});
        loadMcpConfig({ config: ${JSON.stringify(configPath)} });
      `;
      const result = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
          env: {
            ...process.env,
            GIT_DIR: undefined,
            GIT_WORK_TREE: undefined,
            // Stops git walking up into a repo that happens to enclose tmpdir.
            GIT_CEILING_DIRECTORIES: outsideRepo,
            NEW_RELIC_LICENSE_KEY: 'test-key',
            NEW_RELIC_ACCOUNT_ID: '12345',
            USER: undefined,
            USERNAME: undefined,
          },
        },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('fatal:');
    } finally {
      rmSync(outsideRepo, { recursive: true, force: true });
    }
  });

  it('orgId loaded from NEW_RELIC_AI_ORG_ID env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_AI_ORG_ID = 'acme-corp';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.orgId).toBe('acme-corp');
  });

  it('orgId defaults to null when not set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.orgId).toBeNull();
  });

  it('nrApiKey loaded from NEW_RELIC_API_KEY env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NEW_RELIC_API_KEY = 'NRAK-abc123';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.nrApiKey).toBe('NRAK-abc123');
  });

  it('nrApiKey is null when not set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.nrApiKey).toBeNull();
  });
});

describe('mode field', () => {
  it("defaults to 'local' when unset and no credentials are configured", () => {
    delete process.env.NR_AI_MODE;
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('local');
  });

  it('reads mode from NR_AI_MODE env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('local');
  });

  it('file value beats default but loses to env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({ mode: 'both' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('local');
  });

  it('file value wins when env var unset', () => {
    delete process.env.NR_AI_MODE;
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ mode: 'both' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('both');
  });
});

describe('licenseKey gating', () => {
  it("throws when mode='cloud' and licenseKey missing", () => {
    const configPath = writeConfigFile({ accountId: '12345' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /Missing required configuration: licenseKey/,
    );
  });

  it("does NOT throw when mode='local' and licenseKey missing", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({});
    expect(() => loadMcpConfig({ config: configPath })).not.toThrow();
  });

  it("throws when mode='both' and licenseKey missing", () => {
    process.env.NR_AI_MODE = 'both';
    const configPath = writeConfigFile({ accountId: '12345' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /Missing required configuration: licenseKey/,
    );
  });

  it("does NOT throw when mode='local' and accountId missing", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({});
    expect(() => loadMcpConfig({ config: configPath })).not.toThrow();
  });

  it.each(['cloud', 'both'])("does NOT throw when mode='%s' and accountId missing", (mode) => {
    process.env.NR_AI_MODE = mode;
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    expect(() => loadMcpConfig({ config: writeConfigFile({}) })).not.toThrow();
  });

  // --local falls back to local mode on this type, not on the message (#479).
  it('throws a MissingCloudCredentialError naming the missing field and the mode', () => {
    const thrown = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      throw new Error('expected loadMcpConfig to throw');
    };

    process.env.NR_AI_MODE = 'both';
    const noKey = thrown(() => loadMcpConfig({ config: writeConfigFile({ accountId: '12345' }) }));
    expect(noKey).toBeInstanceOf(MissingCloudCredentialError);
    expect(noKey).toMatchObject({ missingField: 'licenseKey', mode: 'both' });
  });

  it('throws when NR_AI_MODE is set to an invalid value', () => {
    process.env.NR_AI_MODE = 'offline';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '1234';
    const configPath = writeConfigFile({});
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /Invalid NR_AI_MODE='offline'.*cloud, local, both/,
    );
  });

  it('treats NR_AI_MODE empty string as unset and falls back to file/default', () => {
    process.env.NR_AI_MODE = '';
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('local');
  });

  it('throws when config file mode is invalid (caught by zod)', () => {
    const configPath = writeConfigFile({ mode: 'offline' as 'cloud' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /Config file validation failed.*mode.*Invalid option: expected one of "cloud"\|"local"\|"both"/,
    );
  });
});

describe('mode fail-closed: licenseKey without explicit mode', () => {
  it('throws when licenseKey is in the config file and mode is unset', () => {
    delete process.env.NR_AI_MODE;
    const configPath = writeConfigFile({ licenseKey: 'file-key-123' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(/no explicit mode/);
  });

  it('throws when NEW_RELIC_LICENSE_KEY env is set and mode is unset', () => {
    delete process.env.NR_AI_MODE;
    process.env.NEW_RELIC_LICENSE_KEY = 'env-key-1234567890';
    const configPath = writeConfigFile({});
    expect(() => loadMcpConfig({ config: configPath })).toThrow(/no explicit mode/);
  });

  it("still resolves 'cloud' when the file sets mode explicitly alongside licenseKey", () => {
    delete process.env.NR_AI_MODE;
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ mode: 'cloud', licenseKey: 'file-key-123' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('cloud');
  });

  it("resolves 'local' without throwing when NR_AI_MODE=local and licenseKey is present", () => {
    process.env.NR_AI_MODE = 'local';
    process.env.NEW_RELIC_LICENSE_KEY = 'env-key-1234567890';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.mode).toBe('local');
  });
});

describe('OTLP forward gating on mode=local', () => {
  beforeEach(() => {
    delete process.env.NR_AI_OTLP_FORWARD_ENDPOINT;
    delete process.env.NR_AI_OTLP_FORWARD_HEADERS;
  });

  it("does NOT synthesize NR OTLP defaults when mode='local' and licenseKey is set", () => {
    process.env.NR_AI_MODE = 'local';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.forwardEndpoint).toBeNull();
    expect(config.otlp.forwardHeaders).toEqual({});
  });

  it("DOES synthesize NR OTLP defaults when mode='cloud' and licenseKey is set", () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.forwardEndpoint).toBe('https://otlp.nr-data.net');
    expect(config.otlp.forwardHeaders).toEqual({ 'api-key': 'test-key-1234567890' });
  });

  it("DOES synthesize NR OTLP defaults when mode='both' and licenseKey is set", () => {
    process.env.NR_AI_MODE = 'both';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.forwardEndpoint).toBe('https://otlp.nr-data.net');
    expect(config.otlp.forwardHeaders).toEqual({ 'api-key': 'test-key-1234567890' });
  });

  it("respects explicit env override even when mode='local'", () => {
    process.env.NR_AI_MODE = 'local';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NR_AI_OTLP_FORWARD_ENDPOINT = 'https://collector.example.com';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.forwardEndpoint).toBe('https://collector.example.com');
  });

  it("respects explicit file value even when mode='local'", () => {
    process.env.NR_AI_MODE = 'local';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    const configPath = writeConfigFile({
      otlpForwardEndpoint: 'https://collector.example.com',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.forwardEndpoint).toBe('https://collector.example.com');
  });
});

describe('nested otlp config object, accept-both', () => {
  beforeEach(() => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
    delete process.env.NEW_RELIC_AI_TRANSPORT;
    delete process.env.NR_AI_OTLP_RECEIVER_ENABLED;
    delete process.env.NR_AI_OTLP_RECEIVER_PORT;
    delete process.env.NR_AI_OTLP_RECEIVER_BIND_ADDRESS;
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key-1234567890';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
  });

  it('resolves all 8 fields from the new nested otlp object', () => {
    const configPath = writeConfigFile({
      otlp: {
        endpoint: 'https://nested.example.com',
        headers: { 'x-custom': 'nested-header' },
        transport: 'both',
        receiverEnabled: true,
        receiverPort: 5318,
        receiverBindAddress: '0.0.0.0',
        forwardEndpoint: 'https://forward.example.com',
        forwardHeaders: { 'x-forward': 'nested-forward' },
      },
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.endpoint).toBe('https://nested.example.com');
    expect(config.otlp.headers).toEqual({ 'x-custom': 'nested-header' });
    expect(config.otlp.transport).toBe('both');
    expect(config.otlp.receiverEnabled).toBe(true);
    expect(config.otlp.receiverPort).toBe(5318);
    expect(config.otlp.receiverBindAddress).toBe('0.0.0.0');
    expect(config.otlp.forwardEndpoint).toBe('https://forward.example.com');
    expect(config.otlp.forwardHeaders).toEqual({ 'x-forward': 'nested-forward' });
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/deprecated flat OTLP/);
  });

  it('still resolves legacy flat fields and logs a deprecation warning naming them', () => {
    const configPath = writeConfigFile({
      otlpEndpoint: 'https://legacy.example.com',
      otlpReceiverPort: 5318,
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.endpoint).toBe('https://legacy.example.com');
    expect(config.otlp.receiverPort).toBe(5318);
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/deprecated flat OTLP/);
    expect(stderrOutput).toMatch(/otlpEndpoint/);
    expect(stderrOutput).toMatch(/otlpReceiverPort/);
  });

  it('prefers the nested value over the flat value and does not warn about a shadowed legacy key', () => {
    const configPath = writeConfigFile({
      otlp: { endpoint: 'https://nested-wins.example.com' },
      otlpEndpoint: 'https://legacy-shadowed.example.com',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.otlp.endpoint).toBe('https://nested-wins.example.com');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/deprecated flat OTLP/);
  });

  it('warns about unknown keys inside the nested otlp object', () => {
    const configPath = writeConfigFile({ otlp: { bogusKey: 'x' } });
    loadMcpConfig({ config: configPath });
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/Unknown keys in otlp config/);
    expect(stderrOutput).toContain('bogusKey');
  });
});

describe('dashboard config', () => {
  it("defaults port=7777, host='127.0.0.1', openOnStart=false", () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(7777);
    expect(config.dashboard.host).toBe('127.0.0.1');
    expect(config.dashboard.openOnStart).toBe(false);
  });

  it('reads dashboard.port from NR_AI_DASHBOARD_PORT', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_PORT = '9999';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(9999);
  });

  it('reads dashboard.port from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dashboard: { port: 8888 } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(8888);
  });

  it('env var NR_AI_DASHBOARD_PORT overrides config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_PORT = '9999';
    const configPath = writeConfigFile({ dashboard: { port: 8888 } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(9999);
  });

  it('passes dashboard port 0 through as OS-assigned ephemeral', () => {
    // Port 0 is special-cased: Node's server.listen(0) lets the OS pick an
    // ephemeral port. Required for parallel test runs and useful for users
    // who want to avoid port conflicts. Negative values still fall back to
    // the default 7777 (see test below).
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_PORT = '0';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(0);
  });

  it('falls back to default 7777 when dashboard port is negative', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_PORT = '-1';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(7777);
  });

  it('falls back to default 7777 when dashboard port exceeds 65535', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_PORT = '99999';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.port).toBe(7777);
  });

  it('reads dashboard.host from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dashboard: { host: '127.0.0.1' } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.host).toBe('127.0.0.1');
  });

  it('reads dashboard.host from NR_AI_DASHBOARD_HOST env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_HOST = 'localhost';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.host).toBe('127.0.0.1');
  });

  it('normalizes localhost to 127.0.0.1 without warning', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dashboard: { host: 'localhost' } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.host).toBe('127.0.0.1');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/non-loopback/);
  });

  it("warns and forces host to 127.0.0.1 when non-loopback '0.0.0.0' configured", () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dashboard: { host: '0.0.0.0' } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.host).toBe('127.0.0.1');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/non-loopback/);
    expect(stderrOutput).toMatch(/0\.0\.0\.0/);
  });

  it('warns and forces host to 127.0.0.1 when non-loopback env var set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_HOST = '192.168.1.1';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.host).toBe('127.0.0.1');
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderrOutput).toMatch(/non-loopback/);
    expect(stderrOutput).toMatch(/192\.168\.1\.1/);
  });

  it('reads dashboard.openOnStart from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ dashboard: { openOnStart: true } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.openOnStart).toBe(true);
  });

  it('reads dashboard.openOnStart from NR_AI_DASHBOARD_OPEN env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_OPEN = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.openOnStart).toBe(true);
  });

  it('env var NR_AI_DASHBOARD_OPEN overrides config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_OPEN = 'true';
    const configPath = writeConfigFile({ dashboard: { openOnStart: false } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.openOnStart).toBe(true);
  });

  it('NR_AI_DASHBOARD_OPEN=false does not set openOnStart to true', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_OPEN = 'false';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.openOnStart).toBe(false);
  });

  it('NR_AI_DASHBOARD_OPEN=1 enables openOnStart', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_DASHBOARD_OPEN = '1';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.dashboard.openOnStart).toBe(true);
  });
});

describe('alerts config', () => {
  beforeEach(() => {
    delete process.env.NR_AI_ALERTS_ENABLED;
    delete process.env.NR_AI_ALERTS_INTERVAL_SECONDS;
    delete process.env.NR_AI_ALERTS_OS_NOTIFICATIONS;
    delete process.env.NR_AI_ALERTS_LOG_RETENTION_MB;
    delete process.env.NR_AI_ALERTS_RULES_PATH;
  });

  it('applies sensible defaults when alerts block is missing', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    // Cloud mode default → enabled=false (alerts only apply locally).
    expect(config.alerts.enabled).toBe(false);
    expect(config.alerts.evaluationIntervalSeconds).toBe(30);
    expect(config.alerts.osNotifications).toBe(false);
    expect(config.alerts.logRetentionMb).toBe(10);
    expect(config.alerts.rulesPath).toMatch(/alerts[\/\\]rules\.json$/);
  });

  it("defaults enabled=true when mode='local'", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.enabled).toBe(true);
  });

  it("defaults enabled=true when mode='both'", () => {
    process.env.NR_AI_MODE = 'both';
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.enabled).toBe(true);
  });

  it('reads enabled from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ alerts: { enabled: true } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.enabled).toBe(true);
  });

  it('NR_AI_ALERTS_ENABLED env var overrides file', () => {
    process.env.NR_AI_MODE = 'local';
    process.env.NR_AI_ALERTS_ENABLED = 'false';
    const configPath = writeConfigFile({ alerts: { enabled: true } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.enabled).toBe(false);
  });

  it('reads evaluationIntervalSeconds from env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_INTERVAL_SECONDS = '60';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.evaluationIntervalSeconds).toBe(60);
  });

  it('clamps evaluationIntervalSeconds to min 5', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_INTERVAL_SECONDS = '1';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.evaluationIntervalSeconds).toBe(5);
  });

  it('clamps evaluationIntervalSeconds to max 300', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_INTERVAL_SECONDS = '99999';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.evaluationIntervalSeconds).toBe(300);
  });

  it('reads evaluationIntervalSeconds from config file', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({ alerts: { evaluationIntervalSeconds: 90 } });
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.evaluationIntervalSeconds).toBe(90);
  });

  it('rejects file evaluationIntervalSeconds outside the bounds at validation time', () => {
    const configPath = writeConfigFile({ alerts: { evaluationIntervalSeconds: 9000 } });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(/Config file validation failed/);
  });

  it('reads osNotifications from env var', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_OS_NOTIFICATIONS = 'true';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.osNotifications).toBe(true);
  });

  it('reads logRetentionMb from env var with bounds', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_LOG_RETENTION_MB = '50';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.logRetentionMb).toBe(50);
  });

  it('reads rulesPath from env var when it lives under storagePath', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const c1 = loadMcpConfig({ config: configPath });
    const customRules = resolve(c1.storagePath, 'alerts', 'custom.json');
    process.env.NR_AI_ALERTS_RULES_PATH = customRules;
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.rulesPath).toBe(customRules);
  });

  it('rejects rulesPath that does not end in .json — falls back to default', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_RULES_PATH = '/etc/hosts';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.rulesPath).toMatch(/alerts[\/\\]rules\.json$/);
    expect(config.alerts.rulesPath).not.toBe('/etc/hosts');
  });

  it('rejects rulesPath that resolves outside storagePath — falls back to default', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    process.env.NR_AI_ALERTS_RULES_PATH = '/tmp/elsewhere.json';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.rulesPath).toMatch(/alerts[\/\\]rules\.json$/);
    expect(config.alerts.rulesPath).not.toBe('/tmp/elsewhere.json');
  });

  it('rejects rulesPath with a path-traversal segment', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({});
    const c1 = loadMcpConfig({ config: configPath });
    process.env.NR_AI_ALERTS_RULES_PATH = resolve(c1.storagePath, '..', 'evil.json');
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.rulesPath).toMatch(/alerts[\/\\]rules\.json$/);
  });

  it('does NOT clobber the personalAlertThresholds branch when alerts.* is set', () => {
    process.env.NEW_RELIC_LICENSE_KEY = 'test-key';
    process.env.NEW_RELIC_ACCOUNT_ID = '12345';
    const configPath = writeConfigFile({
      alerts: {
        enabled: true,
        personal: { dailyCostUsd: 99 },
      },
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.alerts.enabled).toBe(true);
    expect(config.personalAlertThresholds.dailyCostUsd).toBe(99);
  });
});

describe('normalizeDeveloperName', () => {
  it('lowercases the input', () => {
    expect(normalizeDeveloperName('JohnDoe')).toBe('johndoe');
  });

  it('replaces spaces with underscores', () => {
    expect(normalizeDeveloperName('John Doe')).toBe('john_doe');
  });

  it('collapses multiple non-alphanumeric chars to a single underscore', () => {
    expect(normalizeDeveloperName('john.doe@example.com')).toBe('john_doe_example_com');
  });

  it('strips leading and trailing underscores', () => {
    expect(normalizeDeveloperName('  john  ')).toBe('john');
  });

  it('preserves hyphens', () => {
    expect(normalizeDeveloperName('john-doe')).toBe('john-doe');
  });

  it('truncates to 64 characters', () => {
    const long = 'a'.repeat(100);
    expect(normalizeDeveloperName(long)).toHaveLength(64);
  });

  it('returns unknown for empty or whitespace-only input', () => {
    expect(normalizeDeveloperName('')).toBe('unknown');
    expect(normalizeDeveloperName('   ')).toBe('unknown');
  });

  it('strips control characters', () => {
    expect(normalizeDeveloperName('john\x00doe')).toBe('johndoe');
    expect(normalizeDeveloperName('john\x1fdoe')).toBe('johndoe');
  });

  it('handles $USER-style values consistently across machines', () => {
    expect(normalizeDeveloperName('jdoe')).toBe('jdoe');
    expect(normalizeDeveloperName('JDOE')).toBe('jdoe');
  });
});

describe('validateConfigFile()', () => {
  it('reports a tier key command that config load would reject as not absolute', () => {
    const tier = (licenseKeyCommand: string[]) => ({
      name: 'org',
      destination: { type: 'nr', licenseKeyCommand },
      eventTypes: ['AiTurnCost'],
    });
    const path = resolve(tmpDir, 'tiers.json');
    writeFileSync(
      path,
      JSON.stringify({
        mode: 'both',
        licenseKey: 'own-key',
        tiers: [tier(['/usr/local/bin/key']), tier(['op', 'read'])],
      }),
    );

    expect(validateConfigFile(path).errors).toEqual([
      'tiers[1].destination.licenseKeyCommand: the first array element must be an absolute path to the executable',
    ]);
  });

  it('reports a top-level key command that config load would reject as not absolute', () => {
    const path = resolve(tmpDir, 'keycmd.json');
    writeFileSync(path, JSON.stringify({ mode: 'cloud', licenseKeyCommand: ['op', 'read'] }));

    expect(validateConfigFile(path).errors).toEqual([
      'licenseKeyCommand: the first array element must be an absolute path to the executable',
    ]);
  });

  it('returns fileExists:false with no errors for a missing file', () => {
    const result = validateConfigFile(resolve(tmpDir, 'nonexistent.json'));
    expect(result.fileExists).toBe(false);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('reports a read error separately from a JSON parse error', () => {
    // Write a directory where a file is expected (unreadable as JSON)
    mkdirSync(resolve(tmpDir, 'notafile.json'));
    const result = validateConfigFile(resolve(tmpDir, 'notafile.json'));
    expect(result.fileExists).toBe(true);
    expect(result.errors[0]).toMatch(/Could not read file/);
  });

  it('reports invalid JSON', () => {
    writeFileSync(resolve(tmpDir, 'bad.json'), 'not json{{{');
    const result = validateConfigFile(resolve(tmpDir, 'bad.json'));
    expect(result.errors[0]).toMatch(/Invalid JSON/);
  });

  it('reports a non-object root value', () => {
    writeFileSync(resolve(tmpDir, 'arr.json'), '[1, 2, 3]');
    const result = validateConfigFile(resolve(tmpDir, 'arr.json'));
    expect(result.errors[0]).toMatch(/JSON object/);
  });

  it('returns no errors or warnings for a valid config', () => {
    writeFileSync(
      resolve(tmpDir, 'valid.json'),
      JSON.stringify({ licenseKey: 'abc', accountId: '12345', mode: 'cloud' }),
    );
    const result = validateConfigFile(resolve(tmpDir, 'valid.json'));
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('reports a Zod type error for a wrong-type field', () => {
    writeFileSync(resolve(tmpDir, 'badtype.json'), JSON.stringify({ enabled: 'yes' }));
    const result = validateConfigFile(resolve(tmpDir, 'badtype.json'));
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain('enabled');
  });

  it('reports a Zod enum error for an invalid mode value', () => {
    writeFileSync(resolve(tmpDir, 'badmode.json'), JSON.stringify({ mode: 'clod' }));
    const result = validateConfigFile(resolve(tmpDir, 'badmode.json'));
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain('mode');
  });

  it('warns about an unknown top-level key with a did-you-mean suggestion', () => {
    writeFileSync(resolve(tmpDir, 'typo.json'), JSON.stringify({ licensekey: 'abc' }));
    const result = validateConfigFile(resolve(tmpDir, 'typo.json'));
    expect(result.warnings[0]).toContain('licensekey');
    expect(result.warnings[0]).toContain('licenseKey');
  });

  it('warns about an unknown key with no suggestion when there is no close match', () => {
    writeFileSync(resolve(tmpDir, 'unknown.json'), JSON.stringify({ completelyWrong: true }));
    const result = validateConfigFile(resolve(tmpDir, 'unknown.json'));
    expect(result.warnings[0]).toContain('completelyWrong');
    expect(result.warnings[0]).not.toContain('did you mean');
  });

  it('warns about unknown keys in nested alerts and dashboard objects', () => {
    writeFileSync(
      resolve(tmpDir, 'nested.json'),
      JSON.stringify({
        alerts: { enabledd: true },
        dashboard: { openOnStarrt: false },
      }),
    );
    const result = validateConfigFile(resolve(tmpDir, 'nested.json'));
    const allWarnings = result.warnings.join('\n');
    expect(allWarnings).toContain('alerts.enabledd');
    expect(allWarnings).toContain('dashboard.openOnStarrt');
  });

  it('never throws, even on empty file', () => {
    writeFileSync(resolve(tmpDir, 'empty.json'), '');
    expect(() => validateConfigFile(resolve(tmpDir, 'empty.json'))).not.toThrow();
  });

  it('returns malformed:false and no mode for a missing file', () => {
    const result = validateConfigFile(resolve(tmpDir, 'missing.json'));
    expect(result.malformed).toBe(false);
    expect(result.mode).toBeUndefined();
  });

  it('returns malformed:true for a file with invalid JSON', () => {
    writeFileSync(resolve(tmpDir, 'badjson.json'), 'not json');
    const result = validateConfigFile(resolve(tmpDir, 'badjson.json'));
    expect(result.malformed).toBe(true);
    expect(result.mode).toBeUndefined();
  });

  it('returns malformed:true for a non-object JSON value', () => {
    writeFileSync(resolve(tmpDir, 'array.json'), '[1,2]');
    const result = validateConfigFile(resolve(tmpDir, 'array.json'));
    expect(result.malformed).toBe(true);
  });

  it('returns malformed:false and mode from a parseable config', () => {
    writeFileSync(resolve(tmpDir, 'withmode.json'), JSON.stringify({ mode: 'local' }));
    const result = validateConfigFile(resolve(tmpDir, 'withmode.json'));
    expect(result.malformed).toBe(false);
    expect(result.mode).toBe('local');
  });

  it('returns malformed:false and mode:undefined when mode key is absent', () => {
    writeFileSync(resolve(tmpDir, 'nomode.json'), JSON.stringify({ licenseKey: 'abc' }));
    const result = validateConfigFile(resolve(tmpDir, 'nomode.json'));
    expect(result.malformed).toBe(false);
    expect(result.mode).toBeUndefined();
  });

  it('returns malformed:false and mode even when Zod reports errors', () => {
    writeFileSync(
      resolve(tmpDir, 'badfield.json'),
      JSON.stringify({ mode: 'cloud', enabled: 'yes' }),
    );
    const result = validateConfigFile(resolve(tmpDir, 'badfield.json'));
    expect(result.malformed).toBe(false);
    expect(result.mode).toBe('cloud');
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('returns storagePath from the parsed config when present', () => {
    writeFileSync(
      resolve(tmpDir, 'withstorage.json'),
      JSON.stringify({ storagePath: '/custom/storage' }),
    );
    const result = validateConfigFile(resolve(tmpDir, 'withstorage.json'));
    expect(result.storagePath).toBe('/custom/storage');
  });

  it('returns storagePath:undefined when storagePath is absent', () => {
    writeFileSync(resolve(tmpDir, 'nostorage.json'), JSON.stringify({ mode: 'local' }));
    const result = validateConfigFile(resolve(tmpDir, 'nostorage.json'));
    expect(result.storagePath).toBeUndefined();
  });
});

describe('homelab config fields', () => {
  beforeEach(() => {
    // The shared beforeEach above forces NR_AI_MODE='cloud' to preserve older
    // fixtures that predate mode becoming fail-closed. Every test here sets
    // an explicit file mode ('local') instead — env wins over file, so it
    // must be cleared for the file value to take effect as these tests intend.
    delete process.env.NR_AI_MODE;
  });

  it('defaults homelabServerUrl and homelabToken to null', () => {
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServerUrl).toBeNull();
    expect(config.homelabToken).toBeNull();
  });

  it('reads homelabServerUrl from env var', () => {
    process.env.NEW_RELIC_AI_HOMELAB_URL = 'http://homelab:7777';
    process.env.NEW_RELIC_AI_HOMELAB_TOKEN = 'test-token';
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServerUrl).toBe('http://homelab:7777');
  });

  it('reads homelabToken from env var', () => {
    process.env.NEW_RELIC_AI_HOMELAB_TOKEN = 'my-secret';
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabToken).toBe('my-secret');
  });

  it('reads homelabServerUrl and homelabToken from config file', () => {
    const configPath = writeConfigFile({
      mode: 'local',
      homelabServerUrl: 'http://mybox:7777',
      homelabToken: 'file-secret',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServerUrl).toBe('http://mybox:7777');
    expect(config.homelabToken).toBe('file-secret');
  });

  it('env var overrides config file for homelabServerUrl', () => {
    process.env.NEW_RELIC_AI_HOMELAB_URL = 'http://env-box:7777';
    process.env.NEW_RELIC_AI_HOMELAB_TOKEN = 'test-token';
    const configPath = writeConfigFile({
      mode: 'local',
      homelabServerUrl: 'http://file-box:7777',
      homelabToken: 'file-token',
    });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServerUrl).toBe('http://env-box:7777');
  });

  it('throws when homelabServerUrl is set without homelabToken', () => {
    process.env.NEW_RELIC_AI_HOMELAB_URL = 'http://homelab:7777';
    const configPath = writeConfigFile({ mode: 'local' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      'homelabServerUrl is set but homelabToken is missing. Set NEW_RELIC_AI_HOMELAB_TOKEN.',
    );
  });

  it('throws when homelabServerUrl has invalid scheme', () => {
    process.env.NEW_RELIC_AI_HOMELAB_URL = 'file:///etc/passwd';
    process.env.NEW_RELIC_AI_HOMELAB_TOKEN = 'some-token';
    const configPath = writeConfigFile({ mode: 'local' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /homelabServerUrl must use http: or https:/,
    );
  });

  it('throws when homelabServerUrl is not a valid URL', () => {
    process.env.NEW_RELIC_AI_HOMELAB_URL = 'not-a-url';
    process.env.NEW_RELIC_AI_HOMELAB_TOKEN = 'some-token';
    const configPath = writeConfigFile({ mode: 'local' });
    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /homelabServerUrl is not a valid URL/,
    );
  });

  it('defaults homelabServer.port to 7777 and bindAddress to 0.0.0.0', () => {
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServer.port).toBe(7777);
    expect(config.homelabServer.bindAddress).toBe('0.0.0.0');
  });

  it('reads homelabServer.port from env var', () => {
    process.env.NEW_RELIC_AI_HOMELAB_SERVER_PORT = '8080';
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServer.port).toBe(8080);
  });

  it('reads homelabServer.bindAddress from env var', () => {
    process.env.NEW_RELIC_AI_HOMELAB_BIND_ADDRESS = '192.168.1.100';
    const configPath = writeConfigFile({ mode: 'local' });
    const config = loadMcpConfig({ config: configPath });
    expect(config.homelabServer.bindAddress).toBe('192.168.1.100');
  });
});

describe('loadMcpConfig() — tiers', () => {
  it('synthesizes one implicit default tier when no tiers array is configured', () => {
    const configPath = writeConfigFile({
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
    });
    const config = loadMcpConfig({ config: configPath });

    expect(config.tiers).toHaveLength(1);
    expect(config.tiers[0].name).toBe('default');
    expect(config.tiers[0].eventTypes).toEqual(['*']);
    expect(config.tiers[0].destination).toEqual({
      type: 'nr',
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
    });
  });

  it('resolves an explicit tiers array under mode=cloud', () => {
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '12345' },
          eventTypes: ['*'],
        },
        {
          name: 'team',
          destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
          eventTypes: ['AiCodingTask', 'AiSubagentTurn'],
        },
      ],
    });
    const config = loadMcpConfig({ config: configPath });

    expect(config.tiers.map((t) => t.name)).toEqual(['personal', 'team']);
    expect(config.tiers[1].eventTypes).toEqual(['AiCodingTask', 'AiSubagentTurn']);
  });

  it('keeps metrics: true on a non-primary nr tier and reports it in the resolved tiers', () => {
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      tiers: [
        {
          name: 'central',
          destination: { type: 'nr', licenseKey: 'lk-central' },
          eventTypes: ['AiCodingTask'],
        },
        {
          name: 'default',
          destination: { type: 'nr', licenseKey: 'lk-user' },
          eventTypes: ['*'],
          metrics: true,
        },
      ],
    });
    const config = loadMcpConfig({ config: configPath });

    expect(config.tiers.map((t) => t.metrics)).toEqual([undefined, true]);
  });

  it('throws when a local tier sets metrics: true', () => {
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      tiers: [
        {
          name: 'central',
          destination: { type: 'nr', licenseKey: 'lk-central' },
          eventTypes: ['*'],
        },
        {
          name: 'org',
          destination: { type: 'local', path: '/tmp/preflight-org' },
          eventTypes: ['AiCodingTask'],
          metrics: true,
        },
      ],
    });

    expect(() => loadMcpConfig({ config: configPath })).toThrow(/Tier "org" sets metrics: true/);
  });

  it('resolves an explicit tiers array under mode=both', () => {
    process.env.NR_AI_MODE = 'both';
    const configPath = writeConfigFile({
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '12345' },
          eventTypes: ['*'],
        },
      ],
    });
    const config = loadMcpConfig({ config: configPath });

    expect(config.mode).toBe('both');
    expect(config.tiers).toHaveLength(1);
  });

  it("throws when an explicit tiers array is present under mode='local'", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '12345' },
          eventTypes: ['*'],
        },
      ],
    });

    expect(() => loadMcpConfig({ config: configPath })).toThrow(
      /tiers.*mode='local'.*mode='cloud' or mode='both'/s,
    );
  });

  it("throws on a tiers array under mode='local' even when the tiers themselves are malformed", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({ tiers: [{ name: '' }] });

    expect(() => loadMcpConfig({ config: configPath })).toThrow(/mode='local'/);
  });

  it("resolves tiers to an empty array under mode='local' when no tiers key is present", () => {
    process.env.NR_AI_MODE = 'local';
    const configPath = writeConfigFile({});
    const config = loadMcpConfig({ config: configPath });

    expect(config.tiers).toEqual([]);
  });

  it('propagates validateTiers() errors at config load (duplicate name)', () => {
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-a', accountId: '12345' },
          eventTypes: ['*'],
        },
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-b', accountId: '67890' },
          eventTypes: ['*'],
        },
      ],
    });

    expect(() => loadMcpConfig({ config: configPath })).toThrow(/Duplicate tier name "personal"/);
  });

  it('propagates validateTiers() errors at config load (unknown event type)', () => {
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-a', accountId: '12345' },
          eventTypes: ['AiNotARealEvent'],
        },
      ],
    });

    expect(() => loadMcpConfig({ config: configPath })).toThrow(/unknown event type/);
  });

  it('does not warn about "tiers" as an unknown config key', () => {
    const warnSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = writeConfigFile({
      mode: 'cloud',
      licenseKey: 'test-key-1234567890',
      accountId: '12345',
      tiers: [
        {
          name: 'personal',
          destination: { type: 'nr', licenseKey: 'lk-a', accountId: '12345' },
          eventTypes: ['*'],
        },
      ],
    });
    loadMcpConfig({ config: configPath });

    const written = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
    warnSpy.mockRestore();
    expect(written).not.toContain('Unknown keys in config file');
  });
});

describe('resolveCompanionMode()', () => {
  const NR_EXPORT = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.nr-data.net:4317',
  };

  it.each<[string, NodeJS.ProcessEnv, boolean | undefined, boolean, CompanionModeSource]>([
    ['env true', { NR_AI_COMPANION_MODE: 'true' }, undefined, true, 'env NR_AI_COMPANION_MODE'],
    ['env "yes"', { NR_AI_COMPANION_MODE: 'yes' }, undefined, true, 'env NR_AI_COMPANION_MODE'],
    ['env "0"', { NR_AI_COMPANION_MODE: '0' }, undefined, false, 'env NR_AI_COMPANION_MODE'],
    [
      'env false beats file true',
      { NR_AI_COMPANION_MODE: 'false' },
      true,
      false,
      'env NR_AI_COMPANION_MODE',
    ],
    [
      'env true beats file false',
      { NR_AI_COMPANION_MODE: 'true' },
      false,
      true,
      'env NR_AI_COMPANION_MODE',
    ],
    [
      'env false beats detection',
      { ...NR_EXPORT, NR_AI_COMPANION_MODE: 'false' },
      undefined,
      false,
      'env NR_AI_COMPANION_MODE',
    ],
    ['unparseable env falls through', { NR_AI_COMPANION_MODE: 'maybe' }, true, true, 'config file'],
    ['file true', {}, true, true, 'config file'],
    ['file false beats detection', NR_EXPORT, false, false, 'config file'],
    ['export to New Relic', NR_EXPORT, undefined, true, 'detected Claude Code OTel export'],
    [
      'telemetry "true"',
      { ...NR_EXPORT, CLAUDE_CODE_ENABLE_TELEMETRY: 'true' },
      undefined,
      true,
      'detected Claude Code OTel export',
    ],
    [
      'exporter list',
      { ...NR_EXPORT, OTEL_METRICS_EXPORTER: 'console,otlp' },
      undefined,
      true,
      'detected Claude Code OTel export',
    ],
    [
      'EU endpoint without scheme',
      { ...NR_EXPORT, OTEL_EXPORTER_OTLP_ENDPOINT: 'otlp.eu01.nr-data.net:4317' },
      undefined,
      true,
      'detected Claude Code OTel export',
    ],
    [
      'metrics-specific endpoint',
      {
        ...NR_EXPORT,
        OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://gov-otlp.nr-data.net/v1/metrics',
      },
      undefined,
      true,
      'detected Claude Code OTel export',
    ],
    [
      'export to another backend',
      { ...NR_EXPORT, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://api.honeycomb.io' },
      undefined,
      false,
      'default',
    ],
    [
      'look-alike host',
      { ...NR_EXPORT, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://evil-nr-data.net' },
      undefined,
      false,
      'default',
    ],
    [
      'no endpoint',
      { ...NR_EXPORT, OTEL_EXPORTER_OTLP_ENDPOINT: undefined },
      undefined,
      false,
      'default',
    ],
    ['exporter none', { ...NR_EXPORT, OTEL_METRICS_EXPORTER: 'none' }, undefined, false, 'default'],
    [
      'prometheus exporter',
      { ...NR_EXPORT, OTEL_METRICS_EXPORTER: 'prometheus' },
      undefined,
      false,
      'default',
    ],
    [
      'exporter unset',
      { ...NR_EXPORT, OTEL_METRICS_EXPORTER: undefined },
      undefined,
      false,
      'default',
    ],
    [
      'telemetry off',
      { ...NR_EXPORT, CLAUDE_CODE_ENABLE_TELEMETRY: '0' },
      undefined,
      false,
      'default',
    ],
    [
      'telemetry unset',
      { ...NR_EXPORT, CLAUDE_CODE_ENABLE_TELEMETRY: undefined },
      undefined,
      false,
      'default',
    ],
    ['nothing set', {}, undefined, false, 'default'],
  ])('%s', (_name, env, fileValue, value, source) => {
    expect(resolveCompanionMode(env, fileValue)).toEqual({ value, source });
  });
});

describe('resolveStartupLogLevel()', () => {
  it('prefers the CLI level over every environment variable and the config file', () => {
    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'debug';
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'error';
    const configPath = writeConfigFile({ logLevel: 'info' });
    expect(resolveStartupLogLevel('warn', configPath)).toBe('warn');
  });

  it('prefers NEW_RELIC_AI_MCP_LOG_LEVEL, then NEW_RELIC_AI_LOG_LEVEL, then the config file', () => {
    const configPath = writeConfigFile({ logLevel: 'info' });
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'error';
    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'debug';
    expect(resolveStartupLogLevel(undefined, configPath)).toBe('debug');
    delete process.env.NEW_RELIC_AI_MCP_LOG_LEVEL;
    expect(resolveStartupLogLevel(undefined, configPath)).toBe('error');
    delete process.env.NEW_RELIC_AI_LOG_LEVEL;
    expect(resolveStartupLogLevel(undefined, configPath)).toBe('info');
  });

  it('reads logLevel from the config file when no flag or variable sets it', () => {
    expect(resolveStartupLogLevel(undefined, writeConfigFile({ logLevel: 'warn' }))).toBe('warn');
  });

  it('ignores an invalid environment value and falls through to the next source', () => {
    process.env.NEW_RELIC_AI_MCP_LOG_LEVEL = 'verbose';
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'Error';
    expect(resolveStartupLogLevel(undefined, writeConfigFile({ logLevel: 'warn' }))).toBe('error');
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'loud';
    expect(resolveStartupLogLevel(undefined, writeConfigFile({ logLevel: 'warn' }))).toBe('warn');
  });

  it('treats a config file that fails to load as empty instead of throwing', () => {
    const configPath = resolve(tmpDir, 'broken.json');
    writeFileSync(configPath, '{ not json');
    process.env.NEW_RELIC_AI_LOG_LEVEL = 'error';
    expect(resolveStartupLogLevel(undefined, configPath)).toBe('error');
    delete process.env.NEW_RELIC_AI_LOG_LEVEL;
    expect(resolveStartupLogLevel(undefined, configPath)).toBe('info');
  });
});

describe('redactSensitive() — secrets passed as command arguments', () => {
  const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';

  it.each([
    ['npm run deploy -- --token secret123', 'secret123'],
    ['npm test -- --password hunter2', 'hunter2'],
    ['deploy --api-key secret123', 'secret123'],
    ['deploy --api_key secret123', 'secret123'],
    ['deploy --auth-token secret123', 'secret123'],
    ['deploy --access-key secret123', 'secret123'],
    ['deploy --secret secret123', 'secret123'],
    ['keytool -password hunter2', 'hunter2'],
    ['deploy --api-key=secret123', 'secret123'],
    ['mysql -u root -psecret123', 'secret123'],
    ['mysqldump -h db -u root -phunter2 shop', 'hunter2'],
    ['mysql -h db -P 3306 -u root -psecret123 shop', 'secret123'],
    ['mysql -h my-prod -u root -psecret123', 'secret123'],
    ['curl -H "X-Api-Key secret123" https://api.example.com', 'secret123'],
    ['curl -H "X-Api-Key: secret123" https://api.example.com', 'secret123'],
    ["curl -H 'X-Auth-Token: secret123' https://api.example.com", 'secret123'],
    ['curl --header "Api-Key secret123" https://api.example.com', 'secret123'],
    [`aws configure set aws_secret_access_key ${AWS_SECRET}`, AWS_SECRET],
    [`AWS_SECRET_ACCESS_KEY=${AWS_SECRET} aws s3 ls`, AWS_SECRET],
    ['deploy --access-token secret123', 'secret123'],
    ['deploy --client-secret secret123', 'secret123'],
    ['deploy --secret-key secret123', 'secret123'],
    ['deploy --private-key secret123', 'secret123'],
    ['deploy --db-password secret123', 'secret123'],
    ['mysql -h db -e "use shop; select 1" -psecret123', 'secret123'],
    ['mysql -u root \\\n  -psecret123 db', 'secret123'],
    [`mysql ${'-h db '.repeat(50)}-psecret123`, 'secret123'],
  ])('redacts the value in %s', (command, secret) => {
    const result = redactSensitive(command);
    expect(result).not.toContain(secret);
    expect(result).toContain('[REDACTED]');
  });

  it.each([
    'docker login -u me --password-stdin',
    'tool --token-file ./token.txt',
    'tool --password-file /run/secrets/pw',
    'aws secretsmanager get-secret-value --secret-name prod/db',
    'cmd --token --verbose',
    'git log --format=%s',
    'mkdir -p src/lib',
    'cp -p a.txt b.txt',
    'ps -p 123',
    'ssh -p 2222 host',
    'mysql -u root -p',
    'mysql -h db -P 3306 -u root -p shop',
    'refresh the token before it expires',
    'the password prompt appears',
    'curl -H "Content-Type: application/json" https://api.example.com',
    'rotate the auth-token every day',
    'mkdir -pv src/lib',
    'mysql -h db -P3306 -u root -p shop',
    'mysql --pager=less shop',
    'pass the api-key header',
    'aws_secret_access_key is required',
    'some-cli --token\nls -la',
    'gh auth token',
    'npm token list',
    'kubectl create secret generic x --from-literal=name=web',
    'docker run -p 8080:80 nginx',
    'pg_dump -p 5432 mydb',
    'git commit -m "fix password reset"',
    "terraform apply -var 'token_ttl=3600'",
    'openssl pkey -in key.pem -passin env:PW',
    'curl -H "Authorization: Bearer short" https://api.example.com',
    'vault kv get -field=token secret/app',
    'cat ~/.config/tool/token-cache.json',
    'mysql -e "select 1" && ls -pa',
    'mysql -e "select 1"; ls -pa',
    'mysql -e "select 1"\nls -pa',
    'mysqldump shop | pv -pt > dump.sql',
    'ls pymysql -pa',
    'ls mysqlbackups -pa',
    'tool --db-password-file ./pw',
    'docker run --name mysql -p3306:3306 mysql:8',
    'docker run --name mysql -p127.0.0.1:3306:3306 mysql:8',
    'git log -p',
    'ls -p',
    'grep -p foo file.txt',
    'some-cli --token \\\n  --verbose',
  ])('leaves %s unchanged', (command) => {
    expect(redactSensitive(command)).toBe(command);
  });

  it.each([
    ['curl --token "my secret" https://x', 'curl [REDACTED] https://x'],
    ["curl --token 'my secret' https://x", 'curl [REDACTED] https://x'],
    ['mysql -p"sec ret" shop', 'mysql [REDACTED] shop'],
    ['curl -H "Api-Key: abc def" https://x', 'curl -H "[REDACTED]" https://x'],
    ["curl -H 'X-Api-Key: abc def' https://x", "curl -H '[REDACTED]' https://x"],
    [
      JSON.stringify('curl --token "my secret" -H "Api-Key: abc def" x'),
      '"curl [REDACTED] -H \\"[REDACTED]\\" x"',
    ],
    ['curl --token="my secret" x', 'curl --[REDACTED] x'],
    ["tool --password='a b S3CRET9' x", 'tool --[REDACTED] x'],
    ['API_KEY="a b S3CRET9" x', '[REDACTED] x'],
    ['deploy --api-key="a b S3CRET9" x', 'deploy [REDACTED] x'],
    ['curl --token "sec\\"S3CRET9" x', 'curl [REDACTED] x'],
    ["curl --token $'a\\' S3CRET9' x", 'curl [REDACTED] x'],
    ['curl --token "a \\\nS3CRET9" x', 'curl [REDACTED] x'],
    ['mysql -p"sec\\"S3CRET9" shop', 'mysql [REDACTED] shop'],
    ['curl -H "X-Api-Key: a\\"S3CRET9" x', 'curl -H "[REDACTED]" x'],
    ['curl --token \\\n  S3CRET9 x', 'curl [REDACTED] x'],
    ['curl -H \\\n    "X-Api-Key: S3CRET9" x', 'curl -H \\\n    "[REDACTED]" x'],
    ['mysql -u root --password= db', 'mysql -u root --[REDACTED]'],
    ['API_KEY="abc"S3CRET9 x', '[REDACTED] x'],
    ['curl --token S3\\\nCRET9 x', 'curl [REDACTED] x'],
    ['mysql -e "select \\"a;b\\"" -pS3CRET9 shop', 'mysql -e "select \\"a;b\\"" [REDACTED] shop'],
    ['deploy --api-key= db', 'deploy [REDACTED]'],
    [
      JSON.stringify('curl --token "sec\\"S3CRET9" -H "X-Api-Key: a\\"S3CRET9" x'),
      '"curl [REDACTED]\\"[REDACTED]\\\\\\"[REDACTED]\\" -H \\"[REDACTED]\\" x"',
    ],
    [JSON.stringify('curl --token \\\n  S3CRET9 x'), '"curl [REDACTED] x"'],
    [
      JSON.stringify('curl --token "a\tS3CRET9" -H "X-Api-Key: k" x'),
      '"curl [REDACTED] -H \\"[REDACTED]\\" x"',
    ],
  ])('redacts the whole quoted value in %s', (command, expected) => {
    expect(redactSensitive(command)).toBe(expected);
  });

  // The collector redacts tool input after JSON.stringify, and terminal output carries
  // colour codes, so a flag often follows a letter or digit.
  describe.each([
    ['--token', 'echo hi', '--token Zq7Xw9secret'],
    ['--db-password', 'echo hi', '--db-password Zq7Xw9secret'],
    ['mysql -p', 'mysql -u root', '-pZq7Xw9secret'],
    ['-H', 'curl', '-H "X-Api-Key: Zq7Xw9 secret"'],
    ['aws_secret_access_key', 'echo hi', `aws_secret_access_key=Zq7Xw9${'a'.repeat(34)}`],
  ])('a %s argument right after a letter or digit', (_rule, before, argument) => {
    it.each([
      ['a JSON-escaped line break', JSON.stringify({ command: `${before}\n${argument}` })],
      ['a JSON-escaped line continuation', JSON.stringify({ command: `${before}\\\n${argument}` })],
      ['a JSON-escaped tab', JSON.stringify({ command: `${before}\t${argument}` })],
      ['a JSON \\u escape', JSON.stringify({ command: `${before}\u0007${argument}` })],
      ['an ANSI colour code', `${before} \u001b[32m${argument}`],
      ['a percent-escape', `${before}%3A${argument}`],
    ])('is redacted after %s', (_context, input) => {
      expect(input).toContain('Zq7Xw9');
      expect(redactSensitive(input)).not.toContain('Zq7Xw9');
    });
  });

  it.each([
    ['repeated mysql -p flags', `mysql${' -p'.repeat(349_000)}`],
    ['repeated quoted mysql -p flags', `mysql${' " -p'.repeat(209_000)}`],
    ['a mysql -e quote that never closes', `mysql -e "${'x -p '.repeat(209_000)}`],
    ['repeated line continuations', `mysql${' \\\n -p'.repeat(150_000)}`],
    ['one word of glued line continuations', `mysql x${'\\\n'.repeat(400_000)}n`],
    ['repeated unclosed --token quotes', '--token "'.repeat(116_000)],
    ['a chain of hyphenated flag words', '--a-'.repeat(262_000)],
    ['repeated unclosed escaped header quotes', '-H \\"Api-Key: '.repeat(75_000)],
    ['repeated JSON escapes before a dash', '\\u0000-'.repeat(131_000)],
    ['repeated unclosed --token= quotes', '--token="'.repeat(117_000)],
    ['repeated --token line continuations', '--token \\\n'.repeat(105_000)],
    ["repeated unclosed --token $' quotes", "--token $'".repeat(105_000)],
    ['repeated unclosed escaped --token quotes', '--token \\"\\\\'.repeat(87_500)],
    ['one --token value of escaped spaces', `--token ${'\\ '.repeat(524_000)}`],
    ['one --token value of quotes, the last unclosed', `--token ${'"'.repeat(1_048_001)}`],
  ])('scans a 1 MB command of %s in linear time', (_shape, command) => {
    const start = performance.now();
    redactSensitive(command);
    // A 1 MB scan takes about 14 ms locally and about 104 ms on a loaded CI runner. A quadratic
    // scan takes minutes at this size, so a 1 s bound keeps the runner's noise from failing it.
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
