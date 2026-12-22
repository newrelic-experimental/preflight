import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import { dirname, resolve } from 'node:path';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { AmazonQAdapter, PlatformRegistry } from '../platforms/index.js';

// Suppress logger output.
jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

// Mock all fs I/O so tests are hermetic.
jest.mock('node:fs', () => {
  const real = jest.requireActual<typeof import('node:fs')>('node:fs');
  return {
    ...real,
    existsSync: jest.fn(),
    readFileSync: jest.fn(),
    accessSync: jest.fn(),
    statSync: jest.fn(),
    realpathSync: jest.fn(),
    constants: real.constants,
  };
});

// Point homedir at a stable test path.
jest.mock('node:os', () => {
  const real = jest.requireActual<typeof import('node:os')>('node:os');
  return { ...real, homedir: () => '/test-home', platform: jest.fn(() => 'darwin') };
});

// Stub schedule module.
jest.mock('./schedule.js', () => ({
  getDashboardDaemonStatus: jest.fn(() => ({ installed: false, readable: false })),
  getScheduleStatus: jest.fn(() => ({ installed: false, readable: false })),
  resolveNodeDir: jest.fn(() => dirname(process.execPath)),
  findExecutableNodeDir: jest.fn(() => ({ dir: null, hasNonExecutable: false })),
}));

jest.mock('./update-support.js', () => ({
  detectUpdateSupport: jest.fn(() => ({ supported: true, repoRoot: '/src/preflight' })),
  upgradeCommandFor: jest.fn((blocker: string) =>
    blocker === 'homebrew' ? 'brew upgrade preflight' : 'npm install -g @newrelic/preflight@latest',
  ),
}));

// Stub config module.
jest.mock('../config.js', () => ({
  validateConfigFile: jest.fn(() => ({
    fileExists: false,
    malformed: false,
    errors: [],
    warnings: [],
    companionMode: undefined,
  })),
  loadMcpConfig: jest.fn(() => ({ mode: 'local', companionMode: false })),
  resolveCompanionMode: jest.fn(() => ({ value: false, source: 'default' })),
  findReceiverDoubleCount: jest.fn(() => null),
  DEFAULT_STORAGE_PATH: '/test-home/.newrelic-preflight',
}));

// Stub install-helper: only detectSettingsPath is redirected — the matching
// logic and hook-event vocabulary stay real so these tests can't drift from
// what the installer actually writes.
jest.mock('./install-helper.js', () => {
  const real = jest.requireActual<typeof import('./install-helper.js')>('./install-helper.js');
  return {
    ...real,
    detectSettingsPath: jest.fn(() => '/test-home/.claude/settings.json'),
  };
});

// Stub platform module.
jest.mock('./claude-mcp-check.js', () => ({
  checkMcpRegistration: jest.fn(() => ({
    check: 'MCP server registration',
    status: 'ok',
    detail: 'mocked',
  })),
}));

jest.mock('./platform.js', () => ({
  isWsl: jest.fn(() => false),
  resolveWindowsHome: jest.fn(() => null),
}));

// Stub storage module.
jest.mock('../storage/index.js', () => ({
  LocalStore: jest.fn().mockImplementation(() => ({
    getLiveLocalDashboardProcess: jest.fn(() => null),
    listLocalInstances: jest.fn(() => []),
    listActiveStdioInstances: jest.fn(() => []),
  })),
  SessionStore: jest.fn().mockImplementation(() => ({
    loadAllSessions: jest.fn(() => []),
  })),
}));

// Stub global fetch.
const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch as unknown as typeof fetch;

import type { DiagnosticCheck } from './diagnostics.js';
import * as schedule from './schedule.js';
import * as updateSupport from './update-support.js';
import * as config from '../config.js';
import * as installHelper from './install-helper.js';
import * as platform from './platform.js';
import { LocalStore, SessionStore } from '../storage/index.js';
import { applyCustomPricing, resolvePricing } from '../metrics/pricing-overlay.js';
import { CI_VENDOR_VARS } from '../usage-reports/resolve.js';
import { localDateKey } from '../lib/date.js';

const mockedExistSync = nodeFs.existsSync as jest.Mock;
const mockedReadFileSync = nodeFs.readFileSync as jest.Mock;
const mockedAccessSync = nodeFs.accessSync as jest.Mock;
const mockedStatSync = nodeFs.statSync as jest.Mock;
const mockedRealpathSync = nodeFs.realpathSync as unknown as jest.Mock;
const mockedPlatform = nodeOs.platform as jest.Mock;
const mockedGetDaemonStatus = schedule.getDashboardDaemonStatus as jest.Mock;
const mockedFindExecutableNodeDir = schedule.findExecutableNodeDir as jest.Mock;
const mockedGetScheduleStatus = schedule.getScheduleStatus as jest.Mock;
const mockedDetectUpdateSupport = updateSupport.detectUpdateSupport as jest.Mock;
const mockedValidateConfig = config.validateConfigFile as jest.Mock;
const mockedLoadMcpConfig = config.loadMcpConfig as jest.Mock;
const mockedFindReceiverDoubleCount = config.findReceiverDoubleCount as jest.Mock;
const mockedDetectSettingsPath = installHelper.detectSettingsPath as jest.Mock;
const mockedIsWsl = platform.isWsl as jest.Mock;

const UNSET_SOURCES = { licenseKey: 'unset', nrApiKey: 'unset', digestWebhookUrl: 'unset' };

function makeOpts() {
  return {
    configPath: '/test-home/.newrelic-preflight/config.json',
    storagePath: '/test-home/.newrelic-preflight',
  };
}

function nrHookEntry(subcommand: string) {
  return {
    matcher: '',
    hooks: [{ type: 'command', command: `preflight-collector ${subcommand}` }],
  };
}

describe('runDiagnostics', () => {
  let runDiagnostics: (opts?: {
    configPath?: string;
    storagePath?: string;
    platform?: string;
    resolveSecrets?: boolean;
  }) => Promise<DiagnosticCheck[]>;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockedPlatform.mockReturnValue('darwin');
    mockedExistSync.mockReturnValue(false);
    mockedReadFileSync.mockReturnValue('{}');
    mockedAccessSync.mockImplementation(() => undefined);
    mockedRealpathSync.mockImplementation((p) => String(p));
    mockedGetDaemonStatus.mockReturnValue({ installed: false, readable: false });
    mockedValidateConfig.mockReturnValue({
      fileExists: false,
      malformed: false,
      errors: [],
      warnings: [],
    });
    mockedLoadMcpConfig.mockReturnValue({ mode: 'local', secretSources: UNSET_SOURCES });
    mockedDetectSettingsPath.mockReturnValue('/test-home/.claude/settings.json');
    mockedIsWsl.mockReturnValue(false);
    mockFetch.mockImplementation(async () => {
      return { ok: true, json: async () => ({ version: '0.0.0' }) } as unknown as Response;
    });
    mockedStatSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    mockedFindExecutableNodeDir.mockReturnValue({ dir: null, hasNonExecutable: false });

    const mod = await import('./diagnostics.js');
    runDiagnostics = mod.runDiagnostics;
  });

  describe('Check 1: Config valid', () => {
    it('returns warn when config file does not exist', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: false,
        malformed: false,
        errors: [],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Config valid')!;
      expect(c.status).toBe('warn');
      expect(c.fix).toBe('preflight setup');
    });

    it('returns fail when config has errors', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        errors: ['mode: bad value'],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Config valid')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('mode: bad value');
    });

    it('returns warn when config has warnings only', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        errors: [],
        warnings: ['Unknown key "foo"'],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Config valid')!;
      expect(c.status).toBe('warn');
    });

    it('returns ok when config is valid', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        errors: [],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Config valid')!;
      expect(c.status).toBe('ok');
    });
  });

  describe('Check: Usage reports', () => {
    // CI and DO_NOT_TRACK turn usage reports off, so these run as if outside them.
    const OPT_OUT_KEYS = ['CI', 'DO_NOT_TRACK', ...CI_VENDOR_VARS] as const;
    const savedOptOut = Object.fromEntries(OPT_OUT_KEYS.map((k) => [k, process.env[k]]));

    beforeEach(() => {
      for (const k of OPT_OUT_KEYS) delete process.env[k];
    });

    afterEach(() => {
      delete process.env.NEW_RELIC_AI_USAGE_REPORTS;
      for (const k of OPT_OUT_KEYS) {
        if (savedOptOut[k] === undefined) delete process.env[k];
        else process.env[k] = savedOptOut[k];
      }
    });

    it('asks the developer to choose when nothing is set', async () => {
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Usage reports')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toBe('not set: nothing is sent until you choose');
      expect(c.fix).not.toContain('Ignored');
    });

    it('names a setting that asked to turn reports on and was ignored', async () => {
      process.env.NEW_RELIC_AI_USAGE_REPORTS = 'true';
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Usage reports')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toBe('not set: nothing is sent until you choose');
      expect(c.fix).toMatch(/^Ignored NEW_RELIC_AI_USAGE_REPORTS=true\. A setting can only turn/);
    });
  });

  describe('Check: Telemetry mode', () => {
    it('reports the resolved mode and env as its source', async () => {
      process.env.NR_AI_MODE = 'both';
      mockedLoadMcpConfig.mockReturnValue({ mode: 'both', secretSources: UNSET_SOURCES });
      const checks = await runDiagnostics(makeOpts());
      delete process.env.NR_AI_MODE;
      const c = checks.find((x) => x.check === 'Telemetry mode')!;
      expect(c.status).toBe('ok');
      expect(c.detail).toBe("Resolved to 'both' (source: env NR_AI_MODE)");
    });

    it('reports the config file as the source when mode came from there', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'cloud',
        errors: [],
        warnings: [],
      });
      mockedLoadMcpConfig.mockReturnValue({ mode: 'cloud', secretSources: UNSET_SOURCES });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Telemetry mode')!;
      expect(c.status).toBe('ok');
      expect(c.detail).toBe("Resolved to 'cloud' (source: config file)");
    });

    it('reports the local default as the source when neither env nor file set a mode', async () => {
      mockedLoadMcpConfig.mockReturnValue({ mode: 'local', secretSources: UNSET_SOURCES });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Telemetry mode')!;
      expect(c.status).toBe('ok');
      expect(c.detail).toBe("Resolved to 'local' (source: default (local))");
    });

    it('surfaces the fail-closed licenseKey-without-mode error as a diagnostic finding, not a crash', async () => {
      mockedLoadMcpConfig.mockImplementation(() => {
        throw new Error(
          'Config has a licenseKey but no explicit mode. Telemetry export is opt-in: ' +
            'set "mode": "cloud" (or "both") in the config file, set NR_AI_MODE, or ' +
            'remove the credentials for local-only use. Previous versions implicitly ' +
            'defaulted to cloud.',
        );
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Telemetry mode')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('no explicit mode');
      expect(c.fix).toBeTruthy();
    });
  });

  describe('Check: Secret sources', () => {
    it('reports which source supplied each secret, never the value', async () => {
      mockedLoadMcpConfig.mockReturnValue({
        mode: 'cloud',
        licenseKey: 'SECRET-LICENSE-VALUE',
        secretSources: { licenseKey: 'command', nrApiKey: 'env', digestWebhookUrl: 'file' },
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Secret sources')).toEqual({
        check: 'Secret sources',
        status: 'ok',
        detail: 'licenseKey: command, nrApiKey: env, digestWebhookUrl: file',
      });
      expect(JSON.stringify(checks)).not.toContain('SECRET-LICENSE-VALUE');
    });

    it('skips, and Telemetry mode names the field, when a secret helper command fails', async () => {
      mockedLoadMcpConfig.mockImplementation(() => {
        throw new Error(
          'Could not read licenseKey from licenseKeyCommand: the command exited with a non-zero status (1).',
        );
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Secret sources')?.status).toBe('skip');
      expect(checks.find((x) => x.check === 'Telemetry mode')?.detail).toBe(
        'Could not resolve config to determine mode: Could not read licenseKey from licenseKeyCommand: the command exited with a non-zero status (1).',
      );
    });
  });

  describe('Check: Companion mode', () => {
    const mockStdioInstances = (instances: unknown[]) =>
      (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
        getLiveLocalDashboardProcess: jest.fn(() => null),
        listLocalInstances: jest.fn(() => []),
        listActiveStdioInstances: jest.fn(() => instances),
      }));
    const makeInstance = (overrides: Record<string, unknown>) => ({
      pid: 12345,
      sessionId: 'sess-1',
      argv: [],
      cwd: '/home',
      startedAt: 0,
      alive: true,
      companionMode: { value: true, source: 'detected Claude Code OTel export' },
      ...overrides,
    });

    it('labels the value as the shell environment when no server is running', async () => {
      mockStdioInstances([]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.status).toBe('ok');
      expect(c.detail).toBe(
        "Resolved to false (source: default) from this shell's environment and Claude Code settings; no running Preflight MCP server to confirm.",
      );
    });

    it("reports the running server's value and notes when the shell differs", async () => {
      mockStdioInstances([makeInstance({})]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.detail).toBe(
        'Running MCP server resolved true (source: detected Claude Code OTel export, PID 12345). This shell would resolve false (source: default).',
      );
    });

    it('does not mention the shell when it agrees with the server', async () => {
      mockStdioInstances([makeInstance({ companionMode: { value: false, source: 'default' } })]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.detail).toBe('Running MCP server resolved false (source: default, PID 12345).');
    });

    it('warns when the receiver forwards Claude Code metrics to New Relic with companion mode off', async () => {
      mockedFindReceiverDoubleCount.mockReturnValueOnce({ grpc: false });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('companionMode: true');
      expect(c.detail).not.toContain('gRPC');
    });

    it('evaluates the receiver check against the loaded config and keeps the base detail', async () => {
      const loadedConfig = { mode: 'local', companionMode: false, secretSources: {} };
      mockedLoadMcpConfig.mockReturnValueOnce(loadedConfig);
      mockedFindReceiverDoubleCount.mockReturnValueOnce({ grpc: false });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(mockedFindReceiverDoubleCount).toHaveBeenCalledWith(process.env, loadedConfig);
      expect(c.detail).toMatch(/^Running MCP server resolved false/);
    });

    it('stays ok when the receiver check finds nothing', async () => {
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Companion mode')!.status).toBe('ok');
    });

    it('adds the gRPC note when Claude Code exports over gRPC', async () => {
      mockedFindReceiverDoubleCount.mockReturnValueOnce({ grpc: true });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.detail).toContain('gRPC');
    });

    it('ignores dead instances and pre-upgrade sidecars without a companion mode', async () => {
      mockStdioInstances([makeInstance({ alive: false }), makeInstance({ companionMode: null })]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Companion mode')!;
      expect(c.detail).toContain("from this shell's environment");
    });
  });

  describe('Check: Unpriced models', () => {
    const mockSessions = (sessions: object[]) =>
      (SessionStore as unknown as jest.Mock).mockImplementation(() => ({
        loadAllSessions: jest.fn(() => sessions.map((s) => ({ startTime: Date.now(), ...s }))),
      }));

    it('reports ok when no recent session has unpriced models', async () => {
      mockSessions([{ sessionId: 'a' }]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c).toEqual({
        check: 'Unpriced models',
        status: 'ok',
        detail: 'No unpriced models in recent sessions.',
      });
    });

    it('names each unpriced model with its call count summed across sessions', async () => {
      mockSessions([
        { unpricedByModel: { 'acme-gateway-x': { calls: 2, tokens: 10 } } },
        { unpricedByModel: { 'acme-gateway-x': { calls: 1, tokens: 5 } } },
      ]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('acme-gateway-x (3 calls)');
      expect(c.fix).toContain('aliases');
      expect(c.fix).toContain('customPricingFile');
    });

    it("counts only the calls made in the window, a resumed session's included", async () => {
      const DAY = 86_400_000;
      const at = (daysAgo: number) => Date.now() - daysAgo * DAY;
      const day = (daysAgo: number) => localDateKey(at(daysAgo));
      const usage = (calls: number) => ({ 'acme-gateway-x': { calls, tokens: 1 } });
      const sessions = [
        // Resumed: 5 calls 20 days ago, 2 calls 2 days ago.
        {
          startTime: at(20),
          endTime: at(2),
          unpricedByModel: usage(7),
          unpricedByDay: { [day(20)]: usage(5), [day(2)]: usage(2) },
        },
        // Wholly before the window.
        {
          startTime: at(20),
          endTime: at(20),
          unpricedByModel: usage(4),
          unpricedByDay: { [day(20)]: usage(4) },
        },
        {
          startTime: at(1),
          endTime: at(1),
          unpricedByModel: usage(1),
          unpricedByDay: { [day(1)]: usage(1) },
        },
        // No day buckets: its calls count on its latest day.
        {
          startTime: at(20),
          endTime: at(3),
          unpricedByModel: { 'acme-legacy': { calls: 6, tokens: 1 } },
        },
        {
          startTime: at(20),
          endTime: at(20),
          unpricedByModel: { 'acme-stale': { calls: 9, tokens: 1 } },
        },
      ];
      // Every file was written just now, so a load that reads files written in
      // the window gets them all; a start-date load gets only the fresh one.
      (SessionStore as unknown as jest.Mock).mockImplementation(() => ({
        loadAllSessions: jest.fn((o: { since: Date; includeModifiedSince?: Date }) =>
          sessions.filter((s) => o.includeModifiedSince || s.startTime >= o.since.getTime()),
        ),
      }));
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c.detail).toContain(': acme-gateway-x (3 calls), acme-legacy (6 calls).');
    });

    it('counts a call on no day when its session started in the window', async () => {
      mockSessions([
        { unpricedByModel: { 'acme-late': { calls: 2, tokens: 1 } }, unpricedByDay: {} },
      ]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c.detail).toContain('acme-late (2 calls)');
    });

    it('drops a model that now resolves to a price', async () => {
      mockSessions([{ unpricedByModel: { 'claude-sonnet-4-6': { calls: 4, tokens: 1 } } }]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c.status).toBe('ok');
    });

    describe('with a customPricingFile', () => {
      // Stands in for the entry point's initModelPricing() call before runDiagnostics.
      const loadAliasFile = (): void => {
        (nodeFs.statSync as jest.Mock).mockReturnValue({ size: 64 });
        (nodeFs.readFileSync as jest.Mock).mockReturnValue(
          JSON.stringify({ aliases: { 'acme-gateway-x': 'claude-sonnet-4-6' } }),
        );
        applyCustomPricing('/test-home/pricing.json');
      };
      afterEach(() => applyCustomPricing(null));

      it('drops a model the loaded file aliases to a priced one', async () => {
        mockSessions([{ unpricedByModel: { 'acme-gateway-x': { calls: 3, tokens: 1200 } } }]);
        loadAliasFile();
        const checks = await runDiagnostics(makeOpts());
        const c = checks.find((x) => x.check === 'Unpriced models')!;
        expect(c.status).toBe('ok');
      });

      it('leaves the pricing the process loaded untouched', async () => {
        // The running server calls runDiagnostics from /api/diagnostics, so a config
        // file that changed since startup must not replace the server's pricing.
        loadAliasFile();
        mockedLoadMcpConfig.mockReturnValue({
          mode: 'local',
          companionMode: false,
          customPricingFile: null,
          secretSources: UNSET_SOURCES,
        });
        await runDiagnostics(makeOpts());
        expect(resolvePricing('acme-gateway-x')).not.toBeNull();
      });
    });

    it('skips with the reason when session history is unreadable', async () => {
      (SessionStore as unknown as jest.Mock).mockImplementation(() => {
        throw new Error('Cannot read sessions');
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Unpriced models')!;
      expect(c).toEqual({
        check: 'Unpriced models',
        status: 'skip',
        detail: 'Could not read session history: Cannot read sessions',
      });
    });
  });

  describe('Check 2: Node version', () => {
    it('returns ok on a supported Node version', async () => {
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Node version')!;
      expect(c.status).toBe('ok');
      expect(c.detail).toContain(process.version);
    });
  });

  describe('Check 3: Daemon installed', () => {
    it('returns skip on non-macOS', async () => {
      mockedPlatform.mockReturnValue('linux');
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon installed')?.status).toBe('skip');
    });

    it('returns warn when daemon not installed', async () => {
      mockedGetDaemonStatus.mockReturnValue({ installed: false, readable: false });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon installed')?.status).toBe('warn');
    });

    it('returns ok when daemon is installed', async () => {
      mockedGetDaemonStatus.mockReturnValue({
        installed: true,
        readable: true,
        envPath: '/opt/homebrew/bin:/usr/bin',
      });
      mockedExistSync.mockReturnValue(true);
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon installed')?.status).toBe('ok');
    });
  });

  describe('Update schedule', () => {
    const findCheck = (checks: DiagnosticCheck[]) =>
      checks.find((x) => x.check === 'Update schedule')!;

    beforeEach(() => {
      mockedGetScheduleStatus.mockReturnValue({ installed: false, readable: false });
      mockedDetectUpdateSupport.mockReturnValue({ supported: true, repoRoot: '/src/preflight' });
    });

    it('returns skip on non-macOS', async () => {
      mockedPlatform.mockReturnValue('linux');
      expect(findCheck(await runDiagnostics(makeOpts())).status).toBe('skip');
    });

    it('returns ok when no schedule is installed', async () => {
      expect(findCheck(await runDiagnostics(makeOpts())).status).toBe('ok');
    });

    it('returns ok when a schedule is installed on a source clone', async () => {
      mockedGetScheduleStatus.mockReturnValue({ installed: true, readable: true });
      expect(findCheck(await runDiagnostics(makeOpts())).status).toBe('ok');
    });

    it('warns with removal and upgrade fix when a schedule is installed on a package-manager install', async () => {
      mockedGetScheduleStatus.mockReturnValue({ installed: true, readable: true });
      mockedDetectUpdateSupport.mockReturnValue({ supported: false, blocker: 'package-manager' });
      const c = findCheck(await runDiagnostics(makeOpts()));
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('com.preflight.update.plist');
      expect(c.fix).toContain('preflight schedule --disable');
      expect(c.fix).toContain('npm install -g @newrelic/preflight@latest');
    });

    it('names brew upgrade, not npm, when the install is Homebrew', async () => {
      mockedGetScheduleStatus.mockReturnValue({ installed: true, readable: true });
      mockedDetectUpdateSupport.mockReturnValue({ supported: false, blocker: 'homebrew' });
      const c = findCheck(await runDiagnostics(makeOpts()));
      expect(c.status).toBe('warn');
      expect(c.fix).toContain('brew upgrade preflight');
      expect(c.fix).not.toContain('npm install');
    });
  });

  describe('Check 4: Daemon node path', () => {
    it('returns skip when daemon not installed', async () => {
      mockedGetDaemonStatus.mockReturnValue({ installed: false, readable: false });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon node path')?.status).toBe('skip');
    });

    it('returns warn for Daemon installed and skip for Daemon node path when plist is unreadable', async () => {
      mockedGetDaemonStatus.mockReturnValue({ installed: true, readable: false });
      const checks = await runDiagnostics(makeOpts());
      const installed = checks.find((x) => x.check === 'Daemon installed')!;
      expect(installed.status).toBe('warn');
      expect(installed.detail).toContain('could not be read');
      const nodePath = checks.find((x) => x.check === 'Daemon node path')!;
      expect(nodePath.status).toBe('skip');
    });

    it('returns warn (not fail) when plist has no PATH key (older install without node-path injection)', async () => {
      mockedGetDaemonStatus.mockReturnValue({ installed: true, readable: true });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Daemon node path')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('predates node-path injection');
    });

    it('returns ok when a node binary exists in plist PATH', async () => {
      const nodeDir = resolve(process.execPath, '..');
      mockedGetDaemonStatus.mockReturnValue({
        installed: true,
        readable: true,
        envPath: `${nodeDir}:/usr/bin`,
      });
      mockedFindExecutableNodeDir.mockReturnValue({ dir: nodeDir, hasNonExecutable: false });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon node path')?.status).toBe('ok');
    });

    it('returns fail when node dir is missing from plist PATH', async () => {
      mockedGetDaemonStatus.mockReturnValue({
        installed: true,
        readable: true,
        envPath: '/some/other/bin:/usr/bin',
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Daemon node path')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('No executable');
    });

    it('returns fail with permissions message when node binary exists but is not executable', async () => {
      const nodeDir = resolve(process.execPath, '..');
      mockedGetDaemonStatus.mockReturnValue({
        installed: true,
        readable: true,
        envPath: `${nodeDir}:/usr/bin`,
      });
      mockedFindExecutableNodeDir.mockReturnValue({ dir: null, hasNonExecutable: true });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Daemon node path')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('not executable');
    });

    it('returns ok when plist PATH dir has a trailing slash', async () => {
      const nodeDir = resolve(process.execPath, '..');
      mockedGetDaemonStatus.mockReturnValue({
        installed: true,
        readable: true,
        envPath: `${nodeDir}/:/usr/bin`,
      });
      mockedFindExecutableNodeDir.mockReturnValue({ dir: nodeDir, hasNonExecutable: false });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Daemon node path')?.status).toBe('ok');
    });
  });

  describe('Check 5: Hooks wired', () => {
    it('returns fail when settings file does not exist', async () => {
      mockedExistSync.mockImplementation((p) => p !== '/test-home/.claude/settings.json');
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('Settings file not found');
    });

    it('returns fail when hooks are missing', async () => {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json') return JSON.stringify({ hooks: {} });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Hooks wired')?.status).toBe('fail');
    });

    it('returns ok when all six preflight hooks are present', async () => {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({
            hooks: {
              PreToolUse: [nrHookEntry('pre-tool')],
              PostToolUse: [nrHookEntry('post-tool')],
              PostToolUseFailure: [nrHookEntry('post-tool-failure')],
              PermissionRequest: [nrHookEntry('permission-request')],
              PermissionDenied: [nrHookEntry('permission-denied')],
              StopFailure: [nrHookEntry('stop-failure')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Hooks wired')?.status).toBe('ok');
    });

    it('returns fail naming the permission hooks for a pre-upgrade install', async () => {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({
            hooks: {
              PreToolUse: [nrHookEntry('pre-tool')],
              PostToolUse: [nrHookEntry('post-tool')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('PermissionRequest');
      expect(c.detail).toContain('PermissionDenied');
      expect(c.fix).toContain('preflight install');
    });

    it('returns fail naming PostToolUseFailure for an install made before it was registered', async () => {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({
            hooks: {
              PreToolUse: [nrHookEntry('pre-tool')],
              PostToolUse: [nrHookEntry('post-tool')],
              PermissionRequest: [nrHookEntry('permission-request')],
              PermissionDenied: [nrHookEntry('permission-denied')],
              StopFailure: [nrHookEntry('stop-failure')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toMatch(/^PostToolUseFailure not found/);
      expect(c.fix).toBe('preflight install');
    });

    it('includes malformed-file note when one path parses and another fails JSON.parse', async () => {
      mockedIsWsl.mockReturnValue(true);
      const winHome = '/mnt/c/Users/testuser';
      (platform.resolveWindowsHome as jest.Mock).mockReturnValue(winHome);
      const linuxPath = '/test-home/.claude/settings.json';
      const winPath = `${winHome}/.claude/settings.json`;
      mockedDetectSettingsPath.mockReturnValueOnce(linuxPath).mockReturnValueOnce(winPath);
      mockedExistSync.mockImplementation((p) => p === linuxPath || p === winPath);
      mockedReadFileSync.mockImplementation((p) => {
        if (p === linuxPath) throw new SyntaxError('Unexpected token');
        return JSON.stringify({ hooks: {} }); // winPath parses but has no hooks
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain(linuxPath);
      expect(c.detail).toContain('could not be parsed');
    });

    it('uses plural "files" and lists both paths when both settings files fail JSON.parse', async () => {
      mockedIsWsl.mockReturnValue(true);
      const winHome = '/mnt/c/Users/testuser';
      (platform.resolveWindowsHome as jest.Mock).mockReturnValue(winHome);
      const linuxPath = '/test-home/.claude/settings.json';
      const winPath = `${winHome}/.claude/settings.json`;
      mockedDetectSettingsPath.mockReturnValueOnce(linuxPath).mockReturnValueOnce(winPath);
      mockedExistSync.mockImplementation((p) => p === linuxPath || p === winPath);
      mockedReadFileSync.mockImplementation(() => {
        throw new SyntaxError('Unexpected token');
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('files');
      expect(c.detail).toContain(linuxPath);
      expect(c.detail).toContain(winPath);
    });

    it('returns ok when hooks are on the Windows-side path (WSL)', async () => {
      mockedIsWsl.mockReturnValue(true);
      const winHome = '/mnt/c/Users/testuser';
      (platform.resolveWindowsHome as jest.Mock).mockReturnValue(winHome);
      mockedDetectSettingsPath
        .mockReturnValueOnce('/test-home/.claude/settings.json') // Linux path (no hooks)
        .mockReturnValueOnce(`${winHome}/.claude/settings.json`); // Windows path (has hooks)
      mockedExistSync.mockImplementation((p) => p === `${winHome}/.claude/settings.json`);
      mockedReadFileSync.mockImplementation((p) => {
        if (p === `${winHome}/.claude/settings.json`)
          return JSON.stringify({
            hooks: {
              PreToolUse: [nrHookEntry('pre-tool')],
              PostToolUse: [nrHookEntry('post-tool')],
              PostToolUseFailure: [nrHookEntry('post-tool-failure')],
              PermissionRequest: [nrHookEntry('permission-request')],
              PermissionDenied: [nrHookEntry('permission-denied')],
              StopFailure: [nrHookEntry('stop-failure')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Hooks wired')?.status).toBe('ok');
    });

    it('returns warn when every hook event has a custom (non-NR) command', async () => {
      const customEntry = (sub: string) => ({
        matcher: '',
        hooks: [{ type: 'command', command: `/home/user/wrapper.sh ${sub}` }],
      });
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({
            hooks: {
              PreToolUse: [customEntry('pre-tool')],
              PostToolUse: [customEntry('post-tool')],
              PostToolUseFailure: [customEntry('post-tool-failure')],
              PermissionRequest: [customEntry('permission-request')],
              PermissionDenied: [customEntry('permission-denied')],
              StopFailure: [customEntry('stop-failure')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('custom hook command');
      expect(c.detail).toContain('preflight-collector');
      expect(c.fix).toBeDefined();
    });

    it('returns warn when one event has the NR hook and the other has a custom command', async () => {
      const postCustomEntry = {
        matcher: '',
        hooks: [{ type: 'command', command: '/home/user/wrapper.sh post-tool' }],
      };
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({
            hooks: {
              PreToolUse: [nrHookEntry('pre-tool')],
              PostToolUse: [postCustomEntry],
              PostToolUseFailure: [nrHookEntry('post-tool-failure')],
              PermissionRequest: [nrHookEntry('permission-request')],
              PermissionDenied: [nrHookEntry('permission-denied')],
              StopFailure: [nrHookEntry('stop-failure')],
            },
          });
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('PostToolUse');
      expect(c.detail).toContain('custom hook command');
    });

    it('returns fail when one event has the NR hook and the other has no hook at all', async () => {
      // PostToolUse is completely absent — this is a misconfiguration, not a wrapper.
      const preNrEntry = {
        matcher: '',
        hooks: [{ type: 'command', command: 'preflight-collector pre-tool' }],
      };
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json')
          return JSON.stringify({ hooks: { PreToolUse: [preNrEntry] } }); // PostToolUse absent
        return '{}';
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hooks wired')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('PostToolUse');
      expect(c.detail).not.toContain('warn');
    });

    it('skips the Claude Code check and gives manual-verification guidance for a non-Claude platform', async () => {
      mockedExistSync.mockReturnValue(false);
      const checks = await runDiagnostics({ ...makeOpts(), platform: 'kiro' });
      const hooksCheck = checks.find((c: DiagnosticCheck) => c.check === 'Hooks wired');
      expect(hooksCheck?.status).toBe('warn');
      expect(hooksCheck?.detail).toContain('kiro');
      expect(hooksCheck?.fix).toContain('buffer-*.jsonl');
    });

    it('warns that Amazon Q is deprecated and names Kiro CLI as the replacement', async () => {
      mockedExistSync.mockReturnValue(false);
      const checks = await runDiagnostics({ ...makeOpts(), platform: 'amazon-q' });
      const c = checks.find((x: DiagnosticCheck) => x.check === 'Platform support');
      expect(c?.status).toBe('warn');
      expect(c?.detail).toContain('amazon-q is deprecated');
      expect(c?.fix).toContain('Kiro CLI');
    });

    it('warns about a deprecated platform detected from the environment when none is named', async () => {
      mockedExistSync.mockReturnValue(false);
      const detectSpy = jest
        .spyOn(PlatformRegistry.prototype, 'peek')
        .mockReturnValue(new AmazonQAdapter());
      try {
        const checks = await runDiagnostics(makeOpts());
        const c = checks.find((x: DiagnosticCheck) => x.check === 'Platform support');
        expect(c?.fix).toContain('Kiro CLI');
      } finally {
        detectSpy.mockRestore();
      }
    });

    it('adds no platform support check for a platform that is not deprecated', async () => {
      mockedExistSync.mockReturnValue(false);
      const checks = await runDiagnostics({ ...makeOpts(), platform: 'kiro' });
      expect(checks.some((x: DiagnosticCheck) => x.check === 'Platform support')).toBe(false);
    });

    it('fails with the list of known platforms when given an unrecognized platform name', async () => {
      const checks = await runDiagnostics({ ...makeOpts(), platform: 'not-a-real-platform' });
      const hooksCheck = checks.find((c: DiagnosticCheck) => c.check === 'Hooks wired');
      expect(hooksCheck?.status).toBe('fail');
      expect(hooksCheck?.detail).toContain('Unknown platform');
      expect(hooksCheck?.detail).toContain('kiro');
    });

    it('runs the existing Claude Code check unchanged when --platform is omitted', async () => {
      mockedExistSync.mockReturnValue(false);
      const checks = await runDiagnostics(makeOpts());
      const hooksCheck = checks.find((c: DiagnosticCheck) => c.check === 'Hooks wired');
      expect(hooksCheck?.status).toBe('fail');
      expect(hooksCheck?.detail).toContain('Settings file not found');
    });
  });

  describe('Check 6: Hook node path', () => {
    function settingsWithHookCommand(command: string) {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation((p) => {
        if (p === '/test-home/.claude/settings.json') {
          return JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command }] }],
              PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command }] }],
            },
          });
        }
        return '{}';
      });
    }

    it('skips when no NR hook is installed', async () => {
      mockedExistSync.mockImplementation((p) => p === '/test-home/.claude/settings.json');
      mockedReadFileSync.mockImplementation(() => JSON.stringify({ hooks: {} }));
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('skip');
    });

    it('skips when the installed hook uses a bare command name (no absolute path)', async () => {
      settingsWithHookCommand('preflight-collector pre-tool');
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('bare command name');
    });

    it('fails when no node binary is found next to the installed hook', async () => {
      settingsWithHookCommand('"/opt/stale-node/bin/preflight-collector" pre-tool');
      mockedFindExecutableNodeDir.mockReturnValue({ dir: null, hasNonExecutable: false });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('fail');
      expect(c.fix).toBeDefined();
    });

    it('fails with permission error when node binary exists but is not executable', async () => {
      settingsWithHookCommand('"/opt/node/bin/preflight-collector" pre-tool');
      mockedFindExecutableNodeDir.mockReturnValue({ dir: null, hasNonExecutable: true });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('not executable');
      expect(c.fix).toContain('chmod +x');
    });

    it('returns ok when the colocated node binary matches the current Node install', async () => {
      const currentNodeDir = dirname(process.execPath);
      settingsWithHookCommand(`"${currentNodeDir}/preflight-collector" pre-tool`);
      mockedFindExecutableNodeDir.mockReturnValue({ dir: currentNodeDir, hasNonExecutable: false });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('ok');
    });

    it('warns when the colocated node binary differs from the current Node install', async () => {
      settingsWithHookCommand('"/opt/other-node/bin/preflight-collector" pre-tool');
      mockedFindExecutableNodeDir.mockReturnValue({
        dir: '/opt/other-node/bin',
        hasNonExecutable: false,
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('/opt/other-node/bin');
      expect(c.fix).toBeDefined();
    });

    it('returns ok when the hook sits in a version-manager alias that links to the current Node install', async () => {
      const aliasDir = '/test-home/.local/share/fnm/aliases/default/bin';
      const currentNodeDir = dirname(process.execPath);
      settingsWithHookCommand(`"${aliasDir}/preflight-collector" pre-tool`);
      mockedFindExecutableNodeDir.mockReturnValue({ dir: aliasDir, hasNonExecutable: false });
      mockedRealpathSync.mockImplementation((p) => (p === aliasDir ? currentNodeDir : String(p)));
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('ok');
    });

    it('compares the paths unresolved when the hook directory no longer exists', async () => {
      settingsWithHookCommand('"/opt/removed-node/bin/preflight-collector" pre-tool');
      mockedFindExecutableNodeDir.mockReturnValue({
        dir: '/opt/removed-node/bin',
        hasNonExecutable: false,
      });
      mockedRealpathSync.mockImplementation((p) => {
        if (p === '/opt/removed-node/bin') throw new Error('ENOENT');
        return String(p);
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Hook node path')!;
      expect(c.status).toBe('warn');
    });
  });

  describe('Check 7: Storage writable', () => {
    it('returns fail when directory does not exist', async () => {
      mockedExistSync.mockImplementation((p) => p !== '/test-home/.newrelic-preflight');
      const checks = await runDiagnostics(makeOpts());
      const check = checks.find((x) => x.check === 'Storage writable');
      expect(check?.status).toBe('fail');
      expect(check?.detail).toContain('Directory not found');
    });

    it('returns fail with a distinct message when the path exists but is a file, not a directory', async () => {
      mockedExistSync.mockReturnValue(true);
      mockedStatSync.mockImplementation(() => ({ isDirectory: () => false }));
      const checks = await runDiagnostics(makeOpts());
      const check = checks.find((x) => x.check === 'Storage writable');
      expect(check?.status).toBe('fail');
      expect(check?.detail).toContain('exists but is not a directory');
    });

    it('returns fail when directory is not writable', async () => {
      mockedExistSync.mockReturnValue(true);
      mockedStatSync.mockImplementation(() => ({ isDirectory: () => true }));
      mockedAccessSync.mockImplementation(() => {
        throw new Error('EACCES');
      });
      const checks = await runDiagnostics(makeOpts());
      const check = checks.find((x) => x.check === 'Storage writable');
      expect(check?.status).toBe('fail');
      expect(check?.detail).toContain('is not writable');
    });

    it('returns ok when directory is writable', async () => {
      mockedExistSync.mockReturnValue(true);
      mockedStatSync.mockImplementation(() => ({ isDirectory: () => true }));
      mockedAccessSync.mockImplementation(() => undefined);
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'Storage writable')?.status).toBe('ok');
    });
  });

  describe('Check 10: NR reachable', () => {
    const US_KEY = 'a'.repeat(40);
    const EU_KEY = `eu01xx${'a'.repeat(34)}NRAL`;

    function nrTier(licenseKey: string, collectorHost?: string, name = 'default') {
      return {
        name,
        destination: {
          type: 'nr' as const,
          licenseKey,
          ...(collectorHost !== undefined && { collectorHost }),
        },
        eventTypes: ['*'],
      };
    }

    function mockCloudConfig(
      tiers: ReadonlyArray<ReturnType<typeof nrTier>>,
      collectorHost: string | null = null,
    ): void {
      mockedLoadMcpConfig.mockReturnValue({
        mode: 'cloud',
        collectorHost,
        tiers,
        secretSources: UNSET_SOURCES,
      });
    }

    // The version check also uses fetch, so only the calls to NR hosts count.
    function probedUrls(): string[] {
      return mockFetch.mock.calls
        .map(([url]) => String(url))
        .filter((url) => new URL(url).hostname !== 'registry.npmjs.org');
    }

    beforeEach(() => {
      mockCloudConfig([nrTier(US_KEY)]);
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'cloud',
        hasLicenseKey: true,
        errors: [],
        warnings: [],
      });
    });

    it('skips NR check when licenseKey is absent from config and env (prevents misleading ok when events would 403)', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'cloud',
        errors: [],
        warnings: [],
      });
      const origEnv = process.env.NEW_RELIC_LICENSE_KEY;
      delete process.env.NEW_RELIC_LICENSE_KEY;
      const checks = await runDiagnostics(makeOpts());
      process.env.NEW_RELIC_LICENSE_KEY = origEnv;
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('licenseKey not configured');
    });

    it('skips NR check when config file is absent (prevents misleading double-failure on first-time setup)', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: false,
        malformed: false,
        errors: [],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('no config file');
    });

    it('skips NR check when config.json has invalid JSON (prevents misleading fail alongside real config error)', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: true,
        errors: ['invalid JSON'],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('could not be parsed');
    });

    it('returns skip when mode is local', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'local',
        errors: [],
        warnings: [],
      });
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'NR reachable')?.status).toBe('skip');
    });

    it('probes the US production host when nothing selects another', async () => {
      mockFetch.mockResolvedValue({ ok: true } as Response);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(probedUrls()).toEqual(['https://insights-collector.newrelic.com']);
      expect(c.detail).toBe('insights-collector.newrelic.com reachable');
    });

    it('probes the staging host when collectorHost is "staging"', async () => {
      mockCloudConfig([nrTier(US_KEY)], 'staging');
      mockFetch.mockResolvedValue({ ok: true } as Response);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(probedUrls()).toEqual(['https://staging-insights-collector.newrelic.com']);
      expect(c.detail).toBe('staging-insights-collector.newrelic.com reachable');
    });

    it('probes a literal collectorHost, port included', async () => {
      mockCloudConfig([nrTier(US_KEY)], 'collector.example.test:8443');
      mockFetch.mockResolvedValue({ ok: true } as Response);
      await runDiagnostics(makeOpts());
      expect(probedUrls()).toEqual(['https://collector.example.test:8443']);
    });

    it('probes the region of the license key when there is no collectorHost', async () => {
      mockCloudConfig([nrTier(EU_KEY)]);
      mockFetch.mockResolvedValue({ ok: true } as Response);
      await runDiagnostics(makeOpts());
      expect(probedUrls()).toEqual(['https://insights-collector.eu01.nr-data.net']);
    });

    it("probes each tier's own collectorHost, and a shared host once", async () => {
      mockCloudConfig([
        nrTier(US_KEY, 'staging', 'default'),
        nrTier(US_KEY, 'staging', 'copy'),
        nrTier(EU_KEY, undefined, 'eu'),
      ]);
      mockFetch.mockResolvedValue({ ok: true } as Response);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(probedUrls()).toEqual([
        'https://staging-insights-collector.newrelic.com',
        'https://insights-collector.eu01.nr-data.net',
      ]);
      expect(c.status).toBe('ok');
      expect(c.detail).toContain('staging-insights-collector.newrelic.com reachable');
      expect(c.detail).toContain('insights-collector.eu01.nr-data.net reachable');
    });

    it('fails and names the host that cannot be reached when only one tier host is down', async () => {
      mockCloudConfig([nrTier(US_KEY, 'staging', 'default'), nrTier(US_KEY, undefined, 'prod')]);
      mockFetch.mockImplementation(async (url) =>
        String(url).includes('staging')
          ? Promise.reject(new Error('network error'))
          : ({ ok: true } as Response),
      );
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('Could not reach staging-insights-collector.newrelic.com');
      expect(c.detail).toContain('insights-collector.newrelic.com reachable');
    });

    it('warns and names the host that rejected the request on 401', async () => {
      mockCloudConfig([nrTier(US_KEY)], 'staging');
      mockFetch.mockResolvedValue({ ok: false, status: 401 } as Response);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('staging-insights-collector.newrelic.com replied with HTTP 401');
      expect(c.fix).toContain('licenseKey');
    });

    it('skips instead of probing a default host when the config cannot be resolved', async () => {
      mockedLoadMcpConfig.mockImplementation(() => {
        throw new Error('invalid accountId');
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('Telemetry mode');
      expect(probedUrls()).toEqual([]);
    });

    it('skips when the config has no New Relic destination', async () => {
      mockCloudConfig([]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(probedUrls()).toEqual([]);
    });

    it('warns when one host answers 401 and another is fine', async () => {
      mockCloudConfig([nrTier(US_KEY, 'staging', 'default'), nrTier(US_KEY, undefined, 'prod')]);
      mockFetch.mockImplementation(async (url) =>
        String(url).includes('staging')
          ? ({ ok: false, status: 401 } as Response)
          : ({ ok: true } as Response),
      );
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('staging-insights-collector.newrelic.com replied with HTTP 401');
      expect(c.detail).toContain('; insights-collector.newrelic.com reachable');
    });

    it('probes every host at once rather than one after another', async () => {
      mockCloudConfig([nrTier(US_KEY, 'staging', 'default'), nrTier(EU_KEY, undefined, 'eu')]);
      const release: Array<() => void> = [];
      mockFetch.mockImplementation(
        (url) =>
          new Promise<Response>((resolve) => {
            if (new URL(String(url)).hostname === 'registry.npmjs.org') {
              resolve({ ok: true, json: async () => ({}) } as Response);
              return;
            }
            release.push(() => resolve({ ok: true } as Response));
          }),
      );
      const run = runDiagnostics(makeOpts());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(probedUrls()).toHaveLength(2);
      release.forEach((fn) => fn());
      await run;
    });

    it('fails and names a collectorHost that is not a valid host, and still lists every check', async () => {
      mockCloudConfig([nrTier(US_KEY)], 'collector.example.test:99999');
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toBe('collectorHost "collector.example.test:99999" is not a valid host');
      expect(checks.length).toBeGreaterThan(10);
      expect(probedUrls()).toEqual([]);
    });

    it('leaves a login out of the invalid collectorHost it reports', async () => {
      mockCloudConfig([nrTier(US_KEY)], 'user:secret@collector.example.test:99999');
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toBe('collectorHost "collector.example.test:99999" is not a valid host');
      expect(JSON.stringify(checks)).not.toContain('secret');
    });

    it('fails on a collectorHost containing a space', async () => {
      mockCloudConfig([nrTier(US_KEY, 'bad host.example')]);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('"bad host.example" is not a valid host');
    });

    it('says the key comes from a helper when secrets were not resolved and no tier is visible', async () => {
      mockCloudConfig([]);
      const checks = await runDiagnostics({ ...makeOpts(), resolveSecrets: false });
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('comes from a helper');
      expect(probedUrls()).toEqual([]);
    });

    it('returns ok when fetch succeeds', async () => {
      mockFetch.mockResolvedValue({ ok: true } as Response);
      const checks = await runDiagnostics(makeOpts());
      expect(checks.find((x) => x.check === 'NR reachable')?.status).toBe('ok');
    });

    it('returns fail with network error message on fetch rejection', async () => {
      mockFetch.mockRejectedValue(new Error('network error'));
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('Could not reach');
    });

    it('returns fail with timeout message on AbortError', async () => {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      mockFetch.mockRejectedValue(abortErr);
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('fail');
      expect(c.detail).toContain('timed out');
    });

    it('skips NR check when NEW_RELIC_LICENSE_KEY env is whitespace-only (treated as absent)', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'cloud',
        hasLicenseKey: false,
        errors: [],
        warnings: [],
      });
      const origEnv = process.env.NEW_RELIC_LICENSE_KEY;
      process.env.NEW_RELIC_LICENSE_KEY = '   ';
      const checks = await runDiagnostics(makeOpts());
      process.env.NEW_RELIC_LICENSE_KEY = origEnv;
      const c = checks.find((x) => x.check === 'NR reachable')!;
      expect(c.status).toBe('skip');
      expect(c.detail).toContain('set but empty or blank');
    });

    it('still runs the NR reachable check when Config valid has Zod errors on unrelated fields', async () => {
      mockedValidateConfig.mockReturnValue({
        fileExists: true,
        malformed: false,
        mode: 'cloud',
        hasLicenseKey: true,
        errors: ['accountId: Expected string, received number'],
        warnings: [],
      });
      mockFetch.mockResolvedValue({ ok: true } as Response);

      const checks = await runDiagnostics(makeOpts());

      const configCheck = checks.find((x) => x.check === 'Config valid')!;
      expect(configCheck.status).toBe('fail');
      const nrCheck = checks.find((x) => x.check === 'NR reachable')!;
      expect(nrCheck.status).toBe('ok');
    });
  });

  describe('Check 8: Local instances', () => {
    it('reports ok with no --local processes running', async () => {
      (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
        getLiveLocalDashboardProcess: jest.fn(() => null),
        listLocalInstances: jest.fn(() => []),
      }));
      const checks = await runDiagnostics({ configPath: '/tmp/does-not-exist.json' });
      const check = checks.find((c) => c.check === 'Local instances');
      expect(check?.status).toBe('ok');
      expect(check?.detail).toContain('No --local processes running');
    });

    it('reports ok when every live instance is the dashboard owner', async () => {
      (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
        getLiveLocalDashboardProcess: jest.fn(() => ({ pid: 100, argv: [], cwd: '/owner' })),
        listLocalInstances: jest.fn(() => [
          { pid: 100, argv: [], cwd: '/owner', startedAt: Date.now(), alive: true },
        ]),
      }));
      const checks = await runDiagnostics({ configPath: '/tmp/does-not-exist.json' });
      const check = checks.find((c) => c.check === 'Local instances');
      expect(check?.status).toBe('ok');
      expect(check?.fix).toBeUndefined();
    });

    it('reports warn with orphan PIDs and a fix command when idle instances exist', async () => {
      (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
        getLiveLocalDashboardProcess: jest.fn(() => ({ pid: 100, argv: [], cwd: '/owner' })),
        listLocalInstances: jest.fn(() => [
          { pid: 100, argv: [], cwd: '/owner', startedAt: Date.now(), alive: true },
          { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now(), alive: true },
        ]),
      }));
      const checks = await runDiagnostics({ configPath: '/tmp/does-not-exist.json' });
      const check = checks.find((c) => c.check === 'Local instances');
      expect(check?.status).toBe('warn');
      expect(check?.detail).toContain('200');
      expect(check?.fix).toBe('preflight local --clean');
    });

    it('ignores dead entries when counting orphans', async () => {
      (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
        getLiveLocalDashboardProcess: jest.fn(() => null),
        listLocalInstances: jest.fn(() => [
          { pid: 200, argv: [], cwd: '/dead', startedAt: Date.now(), alive: false },
        ]),
      }));
      const checks = await runDiagnostics({ configPath: '/tmp/does-not-exist.json' });
      const check = checks.find((c) => c.check === 'Local instances');
      expect(check?.status).toBe('ok');
    });

    it('degrades to a warn check instead of crashing runDiagnostics when LocalStore throws', async () => {
      (LocalStore as unknown as jest.Mock).mockImplementation(() => {
        throw new Error('registry file is corrupt');
      });
      const checks = await runDiagnostics({ configPath: '/tmp/does-not-exist.json' });
      // Every check must still be present — one throwing dependency must not
      // take down the rest of the diagnostic run.
      expect(checks).toHaveLength(17);
      const check = checks.find((c) => c.check === 'Local instances');
      expect(check?.status).toBe('warn');
      expect(check?.detail).toContain('registry file is corrupt');
      expect(check?.fix).toBeUndefined();
    });
  });

  describe('Check 9: Preflight version', () => {
    it('returns ok when the installed version is the latest', async () => {
      const mod = await import('../version.js');
      mockFetch.mockImplementation(async (url: string | URL | Request) => {
        if (new URL(String(url)).hostname === 'registry.npmjs.org') {
          return { ok: true, json: async () => ({ version: mod.VERSION }) } as unknown as Response;
        }
        return { ok: true, json: async () => ({}) } as unknown as Response;
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Preflight version')!;
      expect(c.status).toBe('ok');
    });

    it('returns warn with an upgrade fix command when a newer version is on npm', async () => {
      mockFetch.mockImplementation(async (url: string | URL | Request) => {
        if (new URL(String(url)).hostname === 'registry.npmjs.org') {
          return { ok: true, json: async () => ({ version: '99.0.0' }) } as unknown as Response;
        }
        return { ok: true, json: async () => ({}) } as unknown as Response;
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Preflight version')!;
      expect(c.status).toBe('warn');
      expect(c.detail).toContain('99.0.0');
      expect(c.fix).toBe('npm install -g @newrelic/preflight@latest');
    });

    it('returns skip when the npm registry is unreachable', async () => {
      mockFetch.mockImplementation(async (url: string | URL | Request) => {
        if (new URL(String(url)).hostname === 'registry.npmjs.org') {
          return { ok: false } as unknown as Response;
        }
        return { ok: true, json: async () => ({}) } as unknown as Response;
      });
      const checks = await runDiagnostics(makeOpts());
      const c = checks.find((x) => x.check === 'Preflight version')!;
      expect(c.status).toBe('skip');
    });
  });

  it('loads the config with secret helpers by default, as `doctor` does', async () => {
    await runDiagnostics(makeOpts());

    expect(mockedLoadMcpConfig).toHaveBeenCalledTimes(1);
    expect(mockedLoadMcpConfig).toHaveBeenCalledWith(
      { config: makeOpts().configPath },
      { resolveSecrets: true },
    );
  });

  it('loads the config without running secret helpers when resolveSecrets is false', async () => {
    await runDiagnostics({ ...makeOpts(), resolveSecrets: false });

    expect(mockedLoadMcpConfig).toHaveBeenCalledTimes(1);
    expect(mockedLoadMcpConfig).toHaveBeenCalledWith(
      { config: makeOpts().configPath },
      { resolveSecrets: false },
    );
  });

  it('passes the platform option to the MCP registration check', async () => {
    const { checkMcpRegistration } = await import('./claude-mcp-check.js');
    await runDiagnostics({ ...makeOpts(), platform: 'cursor' });
    expect(checkMcpRegistration).toHaveBeenCalledWith('cursor');
  });

  it('returns every check on macOS', async () => {
    const checks = await runDiagnostics(makeOpts());
    expect(checks).toHaveLength(17);
  });
});
