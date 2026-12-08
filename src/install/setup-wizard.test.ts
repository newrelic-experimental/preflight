import * as fsMod from 'node:fs';
import { join } from 'node:path';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

import { buildConfig, runSetupWizard, copyStarterAlertRules } from './setup-wizard.js';
import * as scheduleMod from './schedule.js';
import * as updateSupportMod from './update-support.js';
import * as keyValidator from './key-validator.js';
import * as cliMod from './cli.js';
import * as platformMod from './platform.js';
import * as dashboardHealthMod from './dashboard-health.js';
import * as keychainMod from './keychain.js';
import * as promptsMod from './wizard-prompts.js';
import * as openUrlMod from './open-url.js';
import type { WizardPrompts } from './wizard-prompts.js';

// ---------------------------------------------------------------------------
// Module-level mocks (hoisted above imports by jest at runtime).
// The buildConfig tests below are unaffected (pure function; no fs/prompts).
// ---------------------------------------------------------------------------
jest.mock('./wizard-prompts.js', () => ({
  createWizardPrompts: jest.fn(),
  printOnRail: (msg = '') => process.stdout.write(msg + '\n'),
  WizardCancelled: class WizardCancelled extends Error {},
}));
jest.mock('@clack/prompts', () => ({
  intro: (msg = '') => process.stdout.write(msg + '\n'),
  outro: (msg = '') => process.stdout.write(msg + '\n'),
  cancel: (msg = '') => process.stdout.write(msg + '\n'),
  note: (msg = '') => process.stdout.write(msg + '\n'),
}));
jest.mock('./open-url.js', () => ({ openUrl: jest.fn(() => true) }));
// The usage-reports question has its own tests; keep it out of the scripted answers here.
jest.mock('../usage-reports/wizard.js', () => ({
  askUsageReportsInWizard: jest.fn(async () => undefined),
}));
jest.mock('node:fs', () => ({
  readFileSync: jest.fn(),
  writeFileSync: jest.fn(),
  renameSync: jest.fn(),
  mkdirSync: jest.fn(),
  existsSync: jest.fn(),
  copyFileSync: jest.fn(),
  chmodSync: jest.fn(),
  realpathSync: jest.fn((p: unknown) => p),
}));
jest.mock('./cli.js', () => ({
  runInstallCli: jest.fn(),
  verifyBinaryOnPath: jest.fn(),
}));
jest.mock('./update-support.js', () => ({
  findRepoRoot: jest.fn(() => null),
  detectUpdateSupport: jest.fn(() => ({ supported: true, repoRoot: '/src/preflight' })),
  upgradeCommandFor: jest.fn((blocker: string) =>
    blocker === 'homebrew' ? 'brew upgrade preflight' : 'npm install -g @newrelic/preflight@latest',
  ),
}));
jest.mock('./platform.js', () => ({
  isWsl: jest.fn(() => false),
  resolveWindowsHome: jest.fn(() => null),
}));
jest.mock('./key-validator.js', () => ({
  validateLicenseKey: jest.fn(),
  validateApiKey: jest.fn(),
  getEventsApiUrl: jest.fn(),
  getNerdgraphUrl: jest.fn(),
}));
jest.mock('./schedule.js', () => ({
  installSchedule: jest.fn(),
  removeSchedule: jest.fn(),
  getScheduleStatus: jest.fn(() => ({ installed: false, readable: false })),
  resolveBinaryPath: jest.fn(() => null),
  installDashboardDaemon: jest.fn(),
}));
jest.mock('./keychain.js', () => ({
  isKeychainSupported: jest.fn(() => false),
  storeInKeychain: jest.fn(),
}));
jest.mock('./dashboard-health.js', () => ({
  getDashboardAddress: jest.fn(),
  waitForHealthyDashboard: jest.fn(),
}));

// The retention prompt sits between the budget and dashboard-port questions. The
// positional answer lists predate it, so every helper answers it with Enter and
// consumes no slot. Retention tests answer it explicitly.
function isRetentionPrompt(prompt: unknown): boolean {
  return String(prompt).includes('Retention policy');
}

// The tier questions sit between the last settings question and the config write.
// The positional answer lists predate them, so they take no slot: each is answered
// with Enter (no tier) unless a test queues answers in `tierAnswers`.
const TIER_PROMPT =
  /^(Add another tier|Tier |Which events does this tier|Event types, separated|Send this tier|Where does this tier)/;
function isTierPrompt(prompt: unknown): boolean {
  return TIER_PROMPT.test(String(prompt));
}
let tierAnswers: string[] = [];

// Typed handles to the mocked module functions.
const mockedKeyValidator = {
  validateLicenseKey: keyValidator.validateLicenseKey as jest.MockedFunction<
    typeof keyValidator.validateLicenseKey
  >,
  validateApiKey: keyValidator.validateApiKey as jest.MockedFunction<
    typeof keyValidator.validateApiKey
  >,
};
const mockedKeychain = keychainMod as unknown as {
  isKeychainSupported: jest.Mock;
  storeInKeychain: jest.Mock;
};
const mockedFs = fsMod as unknown as {
  readFileSync: jest.Mock;
  writeFileSync: jest.Mock;
  mkdirSync: jest.Mock;
  existsSync: jest.Mock;
  copyFileSync: jest.Mock;
  chmodSync: jest.Mock;
  realpathSync: jest.Mock;
};
const mockedPrompts = promptsMod as unknown as { createWizardPrompts: jest.Mock };

/**
 * Answers the wizard's questions from a scripted list of typed strings, read
 * the way a person typing them would mean them: '' takes the question's
 * default, "y"/"n" answer a confirm, and a select takes an option's value or
 * its 1-based position.
 */
function scriptedPrompts(rl: { question: jest.Mock }): WizardPrompts {
  const next = async (message: string) =>
    isTierPrompt(message)
      ? (tierAnswers.shift() ?? '')
      : String((await rl.question(message)) ?? '').trim();
  const text: WizardPrompts['text'] = async (q) =>
    (await next(q.message)) || (q.defaultValue ?? '');
  return {
    text,
    password: text,
    async confirm(q) {
      const raw = (await next(q.message)).toLowerCase();
      if (raw === 'y' || raw === 'yes') return true;
      if (raw === 'n' || raw === 'no') return false;
      return q.initialValue;
    },
    async select(q) {
      const raw = (await next(q.message)).toLowerCase();
      const byValue = q.options.find((o) => o.value === raw);
      const byPosition = /^\d+$/.test(raw) ? q.options[Number(raw) - 1] : undefined;
      return (byValue ?? byPosition)?.value ?? q.initialValue;
    },
  };
}
const mockedSchedule = scheduleMod as unknown as {
  installSchedule: jest.Mock;
  resolveBinaryPath: jest.Mock;
  installDashboardDaemon: jest.Mock;
};
const mockedDashboardHealth = {
  getDashboardAddress: dashboardHealthMod.getDashboardAddress as jest.MockedFunction<
    typeof dashboardHealthMod.getDashboardAddress
  >,
  waitForHealthyDashboard: dashboardHealthMod.waitForHealthyDashboard as jest.MockedFunction<
    typeof dashboardHealthMod.waitForHealthyDashboard
  >,
};
const mockedCli = {
  runInstallCli: cliMod.runInstallCli as jest.MockedFunction<typeof cliMod.runInstallCli>,
  verifyBinaryOnPath: cliMod.verifyBinaryOnPath as jest.MockedFunction<
    typeof cliMod.verifyBinaryOnPath
  >,
};
const mockedPlatform = platformMod as unknown as {
  isWsl: jest.Mock;
  resolveWindowsHome: jest.Mock;
};

// ---------------------------------------------------------------------------
// copyStarterAlertRules
// ---------------------------------------------------------------------------

describe('copyStarterAlertRules', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('copies the source file when destination does not exist', () => {
    mockedFs.existsSync.mockImplementation((p: unknown) => p === '/src/rules.json');
    mockedFs.copyFileSync.mockReturnValue(undefined);
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.chmodSync.mockReturnValue(undefined);

    const result = copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(result.copied).toBe(true);
    expect(mockedFs.copyFileSync).toHaveBeenCalledWith(
      '/src/rules.json',
      '/dest/alerts/rules.json',
    );
  });

  it('skips when destination already exists', () => {
    mockedFs.existsSync.mockReturnValue(true);

    const result = copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(result.copied).toBe(false);
    expect(result.reason).toBe('exists');
    expect(mockedFs.copyFileSync).not.toHaveBeenCalled();
  });

  it('creates the destination directory with 0o700 permissions', () => {
    mockedFs.existsSync.mockImplementation((p: unknown) => p === '/src/rules.json');
    mockedFs.copyFileSync.mockReturnValue(undefined);
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.chmodSync.mockReturnValue(undefined);

    copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(mockedFs.mkdirSync).toHaveBeenCalledWith('/dest/alerts', {
      recursive: true,
      mode: 0o700,
    });
  });

  it('chmods the copied file to 0o600', () => {
    mockedFs.existsSync.mockImplementation((p: unknown) => p === '/src/rules.json');
    mockedFs.copyFileSync.mockReturnValue(undefined);
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.chmodSync.mockReturnValue(undefined);

    copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(mockedFs.chmodSync).toHaveBeenCalledWith('/dest/alerts/rules.json', 0o600);
  });

  it('returns a friendly reason when the source is missing', () => {
    mockedFs.existsSync.mockReturnValue(false);

    const result = copyStarterAlertRules({
      sourcePath: '/nope/does-not-exist.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(result.copied).toBe(false);
    expect(result.reason).toBe('source-missing');
    expect(mockedFs.copyFileSync).not.toHaveBeenCalled();
  });

  it('returns the error message when copyFileSync throws', () => {
    mockedFs.existsSync.mockImplementation((p: unknown) => p === '/src/rules.json');
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.copyFileSync.mockImplementation(() => {
      throw new Error('disk full');
    });

    const result = copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(result.copied).toBe(false);
    expect(result.reason).toContain('disk full');
  });

  it('still reports success if chmod fails (Windows path)', () => {
    mockedFs.existsSync.mockImplementation((p: unknown) => p === '/src/rules.json');
    mockedFs.copyFileSync.mockReturnValue(undefined);
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.chmodSync.mockImplementation(() => {
      throw new Error('chmod ENOSYS');
    });

    const result = copyStarterAlertRules({
      sourcePath: '/src/rules.json',
      destPath: '/dest/alerts/rules.json',
    });

    expect(result.copied).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// defaultStarterRulesSource — repo-root-fallback branch
// findRepoRoot() is mocked to return null for every test in this file (see
// the module-level jest.mock('./cli.js', ...) above), so every wizard run
// already exercises this fallback — this test is the first to assert on the
// exact resolved sourcePath it produces.
// ---------------------------------------------------------------------------

describe('defaultStarterRulesSource fallback (via runSetupWizard)', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    mockedFs.existsSync.mockReturnValue(false); // starter rules "source missing" — simplest path
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  it('resolves the starter-rules source two directories up from the entry point when findRepoRoot returns null', async () => {
    const originalArgv1 = process.argv[1];
    process.argv[1] = '/opt/preflight/dist/index.js';
    mockedFs.realpathSync.mockImplementation((p: unknown) => p);

    // Order for local mode: mode, developer, teamId, projectId, repoUrlEnabled,
    // sessionBudget, dashboardPort, copyStarterRules (blank = default yes, so
    // copyStarterAlertRules actually runs), installHooks='n' (skip hooks).
    let i = 0;
    const values = ['local', 'tester', '', '', '', '', '', '', 'n'];
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );

    await runSetupWizard();

    process.argv[1] = originalArgv1;
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    // copyStarterAlertRules reports "source-missing" (existsSync returns false above);
    // the wizard prints this outcome without the resolved path, so instead assert
    // indirectly: existsSync was asked about a path ending in the expected fallback
    // location, proving defaultStarterRulesSource computed it correctly.
    const checkedPaths = mockedFs.existsSync.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(
      checkedPaths.some((p) => p.endsWith(join('opt', 'examples', 'local-alert-rules.json'))),
    ).toBe(true);
    void output;
  });
});

describe('buildConfig on a config that already has tiers', () => {
  const inputs = {
    accountId: '999',
    licenseKey: 'NEW-KEY',
    developer: 'dev',
    teamId: null,
    projectId: null,
    repoUrlEnabled: true,
    sessionBudgetUsd: null,
  };
  const existing = {
    licenseKey: 'OLD-KEY',
    accountId: '111',
    mode: 'both' as const,
    tiers: [
      {
        name: 'default',
        destination: { type: 'nr', licenseKey: 'OLD-KEY', accountId: '111' },
        eventTypes: ['*'],
        metrics: true,
      },
      {
        name: 'org',
        destination: { type: 'nr', licenseKey: 'ORG-KEY' },
        eventTypes: ['AiCodingTask'],
      },
    ],
  };

  it('drops the tiers when the rerun switches to local mode', () => {
    const config = buildConfig(existing, { ...inputs, mode: 'local' });

    expect(config.mode).toBe('local');
    expect(config).not.toHaveProperty('tiers');
  });

  it('writes a new plaintext key to the default tier and leaves other tiers alone', () => {
    const config = buildConfig(existing, { ...inputs, mode: 'cloud' });
    const tiers = config.tiers as Array<Record<string, unknown>>;

    expect(config.licenseKey).toBe('NEW-KEY');
    expect(tiers[0]).toEqual({
      name: 'default',
      destination: { type: 'nr', licenseKey: 'NEW-KEY', accountId: '999' },
      eventTypes: ['*'],
      metrics: true,
    });
    expect(tiers[1]).toEqual(existing.tiers[1]);
  });

  it('writes a key command to the default tier in place of its plaintext key', () => {
    const config = buildConfig(existing, {
      ...inputs,
      mode: 'cloud',
      licenseKeyCommand: ['/usr/bin/security', 'find-generic-password', '-w'],
    });
    const destination = (config.tiers as Array<{ destination: Record<string, unknown> }>)[0]
      .destination;

    expect(destination).toEqual({
      type: 'nr',
      licenseKeyCommand: ['/usr/bin/security', 'find-generic-password', '-w'],
      accountId: '999',
    });
  });

  it('replaces the default tier key command with a newly typed plaintext key', () => {
    const withCommand = {
      ...existing,
      licenseKey: undefined,
      licenseKeyCommand: ['/usr/bin/security', 'find-generic-password', '-w'],
      tiers: [
        {
          name: 'default',
          destination: {
            type: 'nr',
            licenseKeyCommand: ['/usr/bin/security', 'find-generic-password', '-w'],
            accountId: '111',
          },
          eventTypes: ['*'],
          metrics: true,
        },
      ],
    };

    const config = buildConfig(withCommand, { ...inputs, mode: 'cloud' });
    const destination = (config.tiers as Array<{ destination: Record<string, unknown> }>)[0]
      .destination;

    expect(config).not.toHaveProperty('licenseKeyCommand');
    expect(destination).toEqual({ type: 'nr', licenseKey: 'NEW-KEY', accountId: '999' });
  });

  it('leaves a config without a default tier as it was', () => {
    const noDefault = { ...existing, tiers: [existing.tiers[1]] };

    const config = buildConfig(noDefault, { ...inputs, mode: 'cloud' });

    expect(config.tiers).toEqual(noDefault.tiers);
  });
});

describe('buildConfig', () => {
  it('omits accountId when none was entered', () => {
    const config = buildConfig(
      {},
      {
        accountId: '',
        licenseKey: 'lk',
        developer: 'dev',
        teamId: null,
        projectId: null,
        repoUrlEnabled: false,
        sessionBudgetUsd: null,
        mode: 'cloud',
      },
    );
    expect(config.licenseKey).toBe('lk');
    expect(config).not.toHaveProperty('accountId');
  });

  it('merges new fields with existing config', () => {
    const result = buildConfig(
      { appName: 'my-app', existingField: 'keep-me' },
      {
        accountId: '12345',
        licenseKey: 'nrlic',
        developer: 'alice',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(result.accountId).toBe('12345');
    expect(result.existingField).toBe('keep-me');
  });

  it('omits teamId when null', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(Object.keys(result)).not.toContain('teamId');
  });

  it('includes teamId when provided', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: 'eng',
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(result.teamId).toBe('eng');
  });

  it('omits projectId when null', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(Object.keys(result)).not.toContain('projectId');
  });

  it('includes projectId when provided', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: 'org/repo',
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(result.projectId).toBe('org/repo');
  });

  it('omits sessionBudgetUsd when null', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(Object.keys(result)).not.toContain('sessionBudgetUsd');
  });

  it('includes sessionBudgetUsd when provided', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: 5.0,
      },
    );
    expect(result.sessionBudgetUsd).toBe(5.0);
  });

  it('overwrites existing accountId with new value', () => {
    const result = buildConfig(
      { accountId: 'old', licenseKey: 'old-key' },
      {
        accountId: 'new',
        licenseKey: 'new-key',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(result.accountId).toBe('new');
    expect(result.licenseKey).toBe('new-key');
  });

  it('always writes an explicit mode key, even when inputs.mode is omitted', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
      },
    );
    expect(Object.keys(result)).toContain('mode');
    expect(result.mode).toBe('cloud');
  });

  it('writes the caller-provided mode explicitly when inputs.mode is set', () => {
    const result = buildConfig(
      {},
      {
        accountId: '1',
        licenseKey: 'k',
        developer: 'd',
        teamId: null,
        projectId: null,
        repoUrlEnabled: true,
        sessionBudgetUsd: null,
        mode: 'local',
      },
    );
    expect(result.mode).toBe('local');
  });
});

// ---------------------------------------------------------------------------
// setup-wizard idempotency and env-detection tests
// ---------------------------------------------------------------------------
describe('setup-wizard idempotency and env-detection', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  // Wires readline to answer prompts in sequence; defaults to '' (accept wizard default).
  // Cloud/both mode order: mode, accountId, licenseKey, environment, nrApiKey, developer,
  //   teamId, projectId, repoUrlEnabled, sessionBudget, installHooks.
  // Local mode order: mode, developer, teamId, projectId, repoUrlEnabled, sessionBudget,
  //   dashboardPort, copyStarterRules, installHooks.
  function sequenceAnswers(...answers: (string | undefined)[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (answers[i++] ?? ''),
    );
  }

  it('re-run with existing config preserves unrelated custom fields', async () => {
    const existingConfig = {
      accountId: '12345',
      licenseKey: 'NRLIC-existing',
      developer: 'alice',
      otlpEndpoint: 'https://otlp.example.com', // not managed by wizard
      retainSessionsDays: 90, // not managed by wizard
    };
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(existingConfig));
    sequenceAnswers('', '', '', '', '', '', '', '', 'n');

    await runSetupWizard();

    expect(mockedFs.writeFileSync).toHaveBeenCalledTimes(1);
    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.otlpEndpoint).toBe('https://otlp.example.com');
    expect(written.retainSessionsDays).toBe(90);
    expect(written.accountId).toBe('12345');
  });

  describe('adding a tier', () => {
    const CLOUD_ANSWERS = ['cloud', '', '', '', '', '', '', '', '', '', 'n'];

    afterEach(() => {
      tierAnswers = [];
    });

    function writtenConfig(): Record<string, unknown> {
      return JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
        string,
        unknown
      >;
    }

    beforeEach(() => {
      mockedFs.readFileSync.mockReturnValue(
        JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing', developer: 'alice' }),
      );
    });

    it('merges a tier with a key command after the existing account, keeping that account as the default tier', async () => {
      tierAnswers = [
        'y',
        'team',
        'nr',
        '2222222',
        '/usr/local/libexec/team-key',
        'inherit',
        'safe',
        'y',
        'last',
      ];
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      const written = writtenConfig();
      const tiers = written.tiers as Record<string, unknown>[];
      expect(tiers.map((t) => t.name)).toEqual(['default', 'team']);
      expect(tiers[0]).toMatchObject({ eventTypes: ['*'], metrics: true });
      expect(tiers[1]).toMatchObject({
        destination: {
          type: 'nr',
          accountId: '2222222',
          licenseKeyCommand: ['/usr/local/libexec/team-key'],
        },
        metrics: true,
      });
      expect(JSON.stringify(tiers[1])).not.toContain('licenseKey"');
      expect(tiers[1].eventTypes).toContain('AiCodingTask');
      expect(tiers[1].eventTypes).not.toContain('AiToolCall');
      expect(written.mode).toBe('cloud');
    });

    it('puts the tier first when asked, making it the primary tier', async () => {
      tierAnswers = ['y', 'org', 'nr', '', '/usr/local/libexec/org-key', 'eu', 'all', 'n', 'first'];
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      const tiers = writtenConfig().tiers as Record<string, unknown>[];
      expect(tiers.map((t) => t.name)).toEqual(['org', 'default']);
      expect(tiers[0].eventTypes).toEqual(['*']);
      expect(tiers[0].metrics).toBeUndefined();
      expect(tiers[0].destination).toMatchObject({ collectorHost: 'eu' });
    });

    it('writes no collectorHost on a tier that keeps its own account region', async () => {
      tierAnswers = [
        'y',
        'team',
        'nr',
        '',
        '/usr/local/libexec/team-key',
        'inherit',
        'safe',
        'y',
        'last',
      ];
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      const tiers = writtenConfig().tiers as { destination: Record<string, unknown> }[];
      expect(tiers[1].destination).not.toHaveProperty('collectorHost');
    });

    it('adds a local directory tier', async () => {
      tierAnswers = ['y', 'archive', 'local', '/var/preflight/archive', 'safe', 'last'];
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      const tiers = writtenConfig().tiers as { name: string; destination: unknown }[];
      expect(tiers[1]).toMatchObject({
        name: 'archive',
        destination: { type: 'local', path: '/var/preflight/archive' },
      });
    });

    it('writes no tiers array when the user declines', async () => {
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      expect(writtenConfig().tiers).toBeUndefined();
    });

    it('does not ask about a tier in local mode', async () => {
      tierAnswers = ['y', 'team'];
      sequenceAnswers('local', '', '', '', '', '', '', '', 'n');

      await runSetupWizard();

      expect(tierAnswers).toEqual(['y', 'team']);
      expect(writtenConfig().tiers).toBeUndefined();
    });

    it('leaves the config unchanged and says so when the tier would fail to load', async () => {
      tierAnswers = [
        'y',
        'team',
        'nr',
        '',
        '/usr/local/libexec/team-key',
        'inherit',
        'custom',
        'NotAnEventType',
      ];
      sequenceAnswers(...CLOUD_ANSWERS);

      await runSetupWizard();

      expect(writtenConfig().tiers).toBeUndefined();
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('Tier not added');
    });
  });

  it('$USER env var auto-populates the developer name when existing config lacks one', async () => {
    const savedUser = process.env.USER;
    process.env.USER = 'Jane Doe';
    try {
      mockedFs.readFileSync.mockReturnValue(
        JSON.stringify({ accountId: '99999', licenseKey: 'NRLIC-test' }),
      );
      sequenceAnswers('', '', '', '', '', '', '', '', 'n');

      await runSetupWizard();

      const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
      const written = JSON.parse(writtenJson) as Record<string, unknown>;
      // normalizeDeveloperName('Jane Doe') → 'jane_doe'
      expect(written.developer).toBe('jane_doe');
    } finally {
      if (savedUser === undefined) delete process.env.USER;
      else process.env.USER = savedUser;
    }
  });

  it('cancellation (readline rejection) before writeFileSync leaves config untouched', async () => {
    mockedFs.readFileSync.mockReturnValue('{}');
    mockRl.question.mockImplementation(() => Promise.reject(new Error('readline closed')));

    await expect(runSetupWizard()).rejects.toThrow('readline closed');

    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('Ctrl-C at a question reports the cancel and exits 130 without writing config', async () => {
    mockedFs.readFileSync.mockReturnValue('{}');
    mockRl.question.mockImplementation(() => Promise.reject(new promptsMod.WizardCancelled()));

    await runSetupWizard();

    expect(process.exitCode).toBe(130);
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Setup cancelled');
    process.exitCode = undefined;
  });

  // loadExisting() must validate via ConfigFileSchema and strip unknown top-level
  // keys, so wizard's later spread (`...existing`) doesn't perpetuate stale fields.
  // Recognized keys still pass through.
  it('strips unknown top-level keys from existing config', async () => {
    const existingConfig = {
      accountId: '12345',
      licenseKey: 'NRLIC-existing',
      developer: 'alice',
      // Unknown / removed keys — must NOT round-trip through buildConfig:
      legacyDeprecatedField: 'remove-me',
      futureField: { nested: true },
    };
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(existingConfig));
    sequenceAnswers('', '', '', '', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(Object.keys(written)).not.toContain('legacyDeprecatedField');
    expect(Object.keys(written)).not.toContain('futureField');
    // Recognized keys still survive.
    expect(written.accountId).toBe('12345');
    expect(written.licenseKey).toBe('NRLIC-existing');
  });

  // Validation failure on a recognized key (e.g. malformed type) logs a warning
  // and falls back to defaults rather than carrying bad data forward via the spread.
  it('falls back to defaults when recognized key has invalid value', async () => {
    const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // accountId must be a string; passing a number triggers safeParse failure.
      const badConfig = {
        accountId: 12345,
        licenseKey: 'NRLIC-existing',
      };
      mockedFs.readFileSync.mockReturnValue(JSON.stringify(badConfig));
      // mode=cloud, accountId, licenseKey, env, apiKey, developer, team, project, repoUrl, budget, hooks
      sequenceAnswers('cloud', '99999', 'NRLIC-new', '', '', 'newdev', '', '', '', '', 'n');

      await runSetupWizard();

      // Wizard wrote with the freshly-prompted values, not the bad ones.
      const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
      const written = JSON.parse(writtenJson) as Record<string, unknown>;
      expect(written.accountId).toBe('99999');
      expect(written.licenseKey).toBe('NRLIC-new');

      // A warning was emitted to stderr.
      const stderrOutput = stderrWriteSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderrOutput).toMatch(/setup-wizard.*invalid values/i);
    } finally {
      stderrWriteSpy.mockRestore();
    }
  });

  it('malformed JSON in existing config does not crash the wizard', async () => {
    mockedFs.readFileSync.mockReturnValue('not-valid-json{{{');
    // Malformed config → no existing mode → defaults 'local'; force 'cloud' explicitly so
    // accountId/licenseKey prompts fire. Final 'n' skips Step 7 auto-update (macOS).
    // Order: mode, accountId, licenseKey, environment, nrApiKey, developer, teamId, projectId,
    //        repoUrl, sessionBudget, installHooks, autoUpdate
    sequenceAnswers('cloud', '12345', 'NRLIC-test', '', '', 'testdev', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    expect(mockedFs.writeFileSync).toHaveBeenCalledTimes(1);
    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.accountId).toBe('12345');
    expect(written.licenseKey).toBe('NRLIC-test');
  });
});

// ---------------------------------------------------------------------------
// repoUrlEnabled prompt — adaptive Y/n default parsing
// ---------------------------------------------------------------------------
describe('setupWizard repoUrlEnabled prompt', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  // Cloud mode order: mode, accountId, licenseKey, environment, nrApiKey, developer,
  //   teamId, projectId, repoUrlEnabled, sessionBudget, installHooks.
  function sequenceAnswers(...answers: (string | undefined)[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (answers[i++] ?? ''),
    );
  }

  it("explicit decline ('n') writes repoUrlEnabled: false", async () => {
    mockedFs.readFileSync.mockReturnValue('{}');
    sequenceAnswers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', 'n', '', 'n');

    await runSetupWizard();

    const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
      string,
      unknown
    >;
    expect(written.repoUrlEnabled).toBe(false);
  });

  it('blank answer preserves an existing repoUrlEnabled: false (does not reset to the true default)', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing', repoUrlEnabled: false }),
    );
    sequenceAnswers('cloud', '', '', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
      string,
      unknown
    >;
    expect(written.repoUrlEnabled).toBe(false);
  });

  it('unrecognized input preserves the shown Y default instead of silently flipping to false (regression)', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing' }),
    );
    // repoUrlEnabled defaults true when unset → shown as [Y/n]. A garbage
    // answer here must NOT disable it, same as any other [Y/n] prompt.
    sequenceAnswers('cloud', '', '', '', '', 'tester', '', '', 'sure', '', 'n');

    await runSetupWizard();

    const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
      string,
      unknown
    >;
    expect(written.repoUrlEnabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Mode branch: cloud / local / both
// ---------------------------------------------------------------------------
describe('setupWizard mode branch', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it("when mode='local' is chosen, does NOT prompt for licenseKey or accountId", async () => {
    // Order: mode, [skipped: accountId, licenseKey], developer, teamId, projectId,
    // repoUrlEnabled, sessionBudget, dashboardPort, copyStarterRules, installHooks
    answers('local', 'tester', '', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    const promptMessages = mockRl.question.mock.calls.map((c) => String(c[0]).toLowerCase());
    expect(promptMessages.some((m) => m.includes('license key —'))).toBe(false);
    expect(promptMessages.some((m) => m.startsWith('account id —'))).toBe(false);

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.mode).toBe('local');
    expect(written.licenseKey).toBeUndefined();
    expect(written.accountId).toBeUndefined();
  });

  it("when mode='local', omits the NR ingest note and account-ID hint", async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('Telemetry note');
    const prompts = mockRl.question.mock.calls.map((c) => String(c[0]));
    const teamPrompt = prompts.find((m) => m.startsWith('Team label'));
    expect(teamPrompt).toBeDefined();
    expect(teamPrompt).not.toContain('NR');
  });

  it("when mode='cloud', prints the NR ingest-cost note and the account-ID hint", async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Telemetry note');
    const prompts = mockRl.question.mock.calls.map((c) => String(c[0]));
    expect(prompts.find((m) => m.startsWith('Team label'))).toContain('not your NR account ID');
  });

  it("when mode='local', persists dashboard config with chosen port", async () => {
    answers('local', 'tester', '', '', '', '', '8080', 'n', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.mode).toBe('local');
    expect(written.dashboard).toEqual({ port: 8080, host: '127.0.0.1', openOnStart: false });
  });

  it("when mode='both', prompts for credentials AND port", async () => {
    answers('both', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', '7777', 'n', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.mode).toBe('both');
    expect(written.accountId).toBe('12345');
    expect(written.licenseKey).toBe('NRLIC-test');
    expect(written.dashboard).toEqual({ port: 7777, host: '127.0.0.1', openOnStart: false });
  });

  // In cloud mode the wizard must not copy the starter alert rules — the alert
  // engine isn't constructed, so the on-disk rules file would be ignored and
  // would just clutter the user's home dir.
  it("when mode='cloud', does NOT copy starter alert rules", async () => {
    // Cloud mode skips the dashboardPort and copyStarterRules prompts,
    // so the answer sequence is shorter than the local/both flows.
    // Order: mode, accountId, licenseKey, environment, nrApiKey, developer, teamId, projectId,
    //        repoUrlEnabled, sessionBudget, installHooks
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.mode).toBe('cloud');
    // The starter rules copy must not have run.
    expect(mockedFs.copyFileSync).not.toHaveBeenCalled();
    // And the user must not have been prompted about it.
    const promptMessages = mockRl.question.mock.calls.map((c) => String(c[0]).toLowerCase());
    expect(promptMessages.some((m) => m.includes('starter alert rules'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Validation rejection paths
// ---------------------------------------------------------------------------
describe('setupWizard input validation', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let consoleErrorSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it('rejects an account ID that is not 1–12 digits', async () => {
    // Explicit 'cloud' mode so accountId/licenseKey prompts fire (default mode is 'local').
    answers('cloud', 'abc-123', 'NRLIC-test', 'tester', '', '', '', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid account ID'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects an account ID with more than 12 digits', async () => {
    answers('cloud', '1234567890123', 'NRLIC-test', 'tester', '', '', '', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid account ID'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a missing license key when none is in existing config', async () => {
    answers('cloud', '12345', '', 'tester', '', '', '', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'License key is required. Set NEW_RELIC_LICENSE_KEY or enter a value above.',
    );
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a non-numeric session budget', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', 'free', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid session budget'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a session budget of zero', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '0', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid session budget'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a negative session budget', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '-5', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid session budget'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a dashboard port of 0 in local mode', async () => {
    // mode=local, [no creds], developer, teamId, projectId, repoUrlEnabled, sessionBudget, dashboardPort
    answers('local', 'tester', '', '', '', '', '0', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid port'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a dashboard port of 65536 in local mode', async () => {
    answers('local', 'tester', '', '', '', '', '65536', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid port'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('rejects a non-numeric dashboard port in both mode', async () => {
    answers('both', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'eight-thousand', 'n');

    await expect(runSetupWizard()).rejects.toThrow('process.exit(1)');

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid port'));
    expect(mockedFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('falls back to existing license key when prompt is blank', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing' }),
    );
    // accept all defaults — blank licenseKey should fall back to existing
    answers('', '', '', '', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.licenseKey).toBe('NRLIC-existing');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('uses NEW_RELIC_LICENSE_KEY env var when prompt is blank and no file config', async () => {
    const origKey = process.env.NEW_RELIC_LICENSE_KEY;
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-from-env';
    try {
      // cloud, accountId, blank licenseKey (→ env var), env, blank apiKey, developer, ...
      answers('cloud', '12345', '', '', '', 'tester', '', '', '', '', 'n');
      await runSetupWizard();
      const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
        string,
        unknown
      >;
      expect(written.licenseKey).toBe('NRLIC-from-env');
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (origKey === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = origKey;
    }
  });

  it('uses NEW_RELIC_ACCOUNT_ID env var when prompt is blank and no file config', async () => {
    const origId = process.env.NEW_RELIC_ACCOUNT_ID;
    process.env.NEW_RELIC_ACCOUNT_ID = '99999';
    try {
      // cloud, blank accountId (→ env var), licenseKey, env, apiKey, developer, ...
      answers('cloud', '', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');
      await runSetupWizard();
      const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
        string,
        unknown
      >;
      expect(written.accountId).toBe('99999');
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (origId === undefined) delete process.env.NEW_RELIC_ACCOUNT_ID;
      else process.env.NEW_RELIC_ACCOUNT_ID = origId;
    }
  });

  it('uses NEW_RELIC_API_KEY env var when prompt is blank and no file config', async () => {
    const origApiKey = process.env.NEW_RELIC_API_KEY;
    process.env.NEW_RELIC_API_KEY = 'NRAK-from-env';
    try {
      // cloud, accountId, licenseKey, env, blank apiKey (→ env var), developer, ...
      answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');
      await runSetupWizard();
      const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
        string,
        unknown
      >;
      expect(written.nrApiKey).toBe('NRAK-from-env');
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (origApiKey === undefined) delete process.env.NEW_RELIC_API_KEY;
      else process.env.NEW_RELIC_API_KEY = origApiKey;
    }
  });

  it('file config license key takes precedence over NEW_RELIC_LICENSE_KEY env var', async () => {
    const origKey = process.env.NEW_RELIC_LICENSE_KEY;
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-from-env';
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-from-file' }),
    );
    try {
      answers('', '', '', '', '', '', '', '', 'n');
      await runSetupWizard();
      const written = JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<
        string,
        unknown
      >;
      expect(written.licenseKey).toBe('NRLIC-from-file');
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (origKey === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = origKey;
    }
  });
});

// ---------------------------------------------------------------------------
// Auto-update wizard step
// ---------------------------------------------------------------------------
describe('setupWizard auto-update step', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const savedPlatform = process.platform;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
  });

  // Cloud mode answer order:
  // mode, accountId, licenseKey, environment, nrApiKey, developer, teamId, projectId,
  // repoUrlEnabled, sessionBudget, installHooks, installCopilotHooks, autoUpdate, updateTime
  function cloudAnswers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it('calls installSchedule with parsed hour and minute when user accepts', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    cloudAnswers(
      'cloud',
      '12345',
      'NRLIC-test',
      '',
      '',
      'dev',
      '',
      '',
      '',
      '',
      'n',
      'n',
      'y',
      '09:00',
    );

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 9, 0);
  });

  it('uses 08:00 as default time when user presses enter', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    cloudAnswers('cloud', '12345', 'NRLIC-test', '', '', 'dev', '', '', '', '', 'n', 'n', 'y', '');

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 8, 0);
  });

  it('does not call installSchedule when user declines auto-update', async () => {
    cloudAnswers('cloud', '12345', 'NRLIC-test', '', '', 'dev', '', '', '', '', 'n', 'n', 'n');

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('prints PATH warning and skips installSchedule when binary not on PATH', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue(null);
    cloudAnswers(
      'cloud',
      '12345',
      'NRLIC-test',
      '',
      '',
      'dev',
      '',
      '',
      '',
      '',
      'n',
      'n',
      'y',
      '08:00',
    );

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('PATH');
  });

  it('skips auto-update step entirely on non-macOS', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // No auto-update answers needed — that step is skipped on non-macOS, but
    // installCopilotHooks is still asked (unconditionally, on every platform).
    cloudAnswers('cloud', '12345', 'NRLIC-test', '', '', 'dev', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('falls back to 08:00 with a warning when the entered time is malformed', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    cloudAnswers(
      'cloud',
      '12345',
      'NRLIC-test',
      '',
      '',
      'dev',
      '',
      '',
      '',
      '',
      'n',
      'n',
      'y',
      'not-a-time',
    );

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 8, 0);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Invalid time "not-a-time"');
  });

  it('falls back to 08:00 with a warning when the entered hour is out of range', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    cloudAnswers(
      'cloud',
      '12345',
      'NRLIC-test',
      '',
      '',
      'dev',
      '',
      '',
      '',
      '',
      'n',
      'n',
      'y',
      '25:00',
    );

    await runSetupWizard();

    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 8, 0);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Invalid time "25:00"');
  });
});

// ---------------------------------------------------------------------------
// Step 6b: Always-on background dashboard daemon (macOS only)
// ---------------------------------------------------------------------------
describe('setupWizard daemon install step', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const savedPlatform = process.platform;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mockedDashboardHealth.getDashboardAddress.mockReturnValue({ host: '127.0.0.1', port: 7777 });
    mockedDashboardHealth.waitForHealthyDashboard.mockResolvedValue(true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
  });

  // Local mode answer order up through Step 6c, then Step 6b, then Step 7 (auto-update, darwin-only):
  // mode, developer, teamId, projectId, repoUrlEnabled, sessionBudget, dashboardPort, copyStarterRules,
  // installHooks, installCopilotHooks, daemonAnswer, autoUpdate
  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it('reports success and calls waitForHealthyDashboard when the daemon health-checks OK', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'y', 'n');

    await runSetupWizard();

    expect(mockedSchedule.installDashboardDaemon).toHaveBeenCalledWith('/usr/local/bin/preflight');
    expect(mockedDashboardHealth.waitForHealthyDashboard).toHaveBeenCalledWith(
      '127.0.0.1',
      7777,
      null,
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Background dashboard daemon installed');
    expect(output).not.toContain('could not be verified');
  });

  it('offers to open the running dashboard at the end', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedDashboardHealth.waitForHealthyDashboard.mockResolvedValue(true);
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'y', 'n', '');

    await runSetupWizard();

    const asked = mockRl.question.mock.calls.map((c) => String(c[0]));
    expect(asked.at(-1)).toContain('Open the dashboard now?');
    expect(openUrlMod.openUrl).toHaveBeenCalledWith('http://127.0.0.1:7777');
  });

  it('points to the dashboard as a next step when no daemon is running', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'n', 'n');

    await runSetupWizard();

    const asked = mockRl.question.mock.calls.map((c) => String(c[0]));
    expect(asked.some((m) => m.includes('Open the dashboard'))).toBe(false);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Then open the dashboard: http://127.0.0.1:7777');
  });

  it('downgrades to a warning when the daemon health-check fails', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedDashboardHealth.waitForHealthyDashboard.mockResolvedValue(false);
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'y', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('could not be verified as healthy');
    expect(output).not.toContain('✓ Background dashboard daemon installed');
  });

  it('skips verification and keeps the success message when dashboard config cannot be loaded', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedDashboardHealth.getDashboardAddress.mockReturnValue(null);
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'y', 'n');

    await runSetupWizard();

    expect(mockedDashboardHealth.waitForHealthyDashboard).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Background dashboard daemon installed');
  });

  it('does not install the daemon when the user declines', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'n', 'n');

    await runSetupWizard();

    expect(mockedSchedule.installDashboardDaemon).not.toHaveBeenCalled();
  });

  it('warns without installing when preflight is not on PATH', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue(null);
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'y', 'n');

    await runSetupWizard();

    expect(mockedSchedule.installDashboardDaemon).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Cannot install dashboard daemon');
  });
});

describe('setupWizard auto-update step on an install where update cannot run', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const savedPlatform = process.platform;
  const mockedUpdateSupport = updateSupportMod as unknown as { detectUpdateSupport: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
  });

  afterEach(() => {
    mockedUpdateSupport.detectUpdateSupport.mockReturnValue({
      supported: true,
      repoRoot: '/src/preflight',
    });
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
  });

  it.each([
    ['package-manager', 'npm install -g @newrelic/preflight@latest'],
    ['homebrew', 'brew upgrade preflight'],
    ['no-git', 'Install git'],
  ])(
    'does not ask about auto-updates or install a schedule on a %s install, and prints %s',
    async (blocker, expected) => {
      mockedUpdateSupport.detectUpdateSupport.mockReturnValue({ supported: false, blocker });
      const values = ['local', 'tester', '', '', '', '', '', 'n', 'n', 'n', 'n'];
      let i = 0;
      mockRl.question.mockImplementation(async (prompt: unknown) =>
        isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
      );

      await runSetupWizard();

      const asked = mockRl.question.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(asked).not.toContain('auto-updates');
      expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain(expected);
    },
  );
});

// ---------------------------------------------------------------------------
// buildConfig — nrApiKey and collectorHost fields
// ---------------------------------------------------------------------------
describe('buildConfig nrApiKey and collectorHost', () => {
  const base = {
    accountId: '1',
    licenseKey: 'k',
    developer: 'd',
    teamId: null,
    projectId: null,
    repoUrlEnabled: true,
    sessionBudgetUsd: null,
  };

  it('omits nrApiKey when null', () => {
    const result = buildConfig({}, { ...base, nrApiKey: null });
    expect(Object.keys(result)).not.toContain('nrApiKey');
  });

  it('includes nrApiKey when provided', () => {
    const result = buildConfig({}, { ...base, nrApiKey: 'NRAK-abc' });
    expect(result.nrApiKey).toBe('NRAK-abc');
  });

  it('omits collectorHost when null (US default)', () => {
    const result = buildConfig({}, { ...base, collectorHost: null });
    expect(Object.keys(result)).not.toContain('collectorHost');
  });

  it('writes collectorHost eu when provided', () => {
    const result = buildConfig({}, { ...base, collectorHost: 'eu' });
    expect(result.collectorHost).toBe('eu');
  });

  it('writes collectorHost staging when provided', () => {
    const result = buildConfig({}, { ...base, collectorHost: 'staging' });
    expect(result.collectorHost).toBe('staging');
  });
});

// ---------------------------------------------------------------------------
// Environment and NR API key wizard steps
// ---------------------------------------------------------------------------
describe('setupWizard environment and nrApiKey steps', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // Prevent the test runner's real NEW_RELIC_API_KEY from bleeding in as a default
    delete process.env.NEW_RELIC_API_KEY;
    // This block's tests never exercise credential-validation failure paths, so
    // give validateLicenseKey/validateApiKey a definite resolved value here rather
    // than relying on whatever a prior describe block's beforeEach last configured
    // (jest.clearAllMocks() clears call history, not mockResolvedValue results).
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    delete process.env.NEW_RELIC_API_KEY;
  });

  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it('writes collectorHost eu when EU environment selected', async () => {
    // Order: mode, accountId, licenseKey, environment=eu, nrApiKey, developer,
    //        teamId, projectId, repoUrlEnabled, sessionBudget, installHooks
    answers('cloud', '12345', 'NRLIC-test', 'eu', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('eu');
  });

  it('omits collectorHost when US environment selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(Object.keys(written)).not.toContain('collectorHost');
  });

  it('defaults to US when license key has no region prefix', async () => {
    // Blank environment answer → accepts auto-detected default (US for keys without known prefix)
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(Object.keys(written)).not.toContain('collectorHost');
  });

  it('defaults to gov when license key starts with gov01', async () => {
    answers('cloud', '12345', 'gov01xx-license', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('gov');
  });

  it('defaults to EU when license key starts with eu01', async () => {
    // Blank environment answer → accepts auto-detected default (EU from eu01 key prefix)
    answers('cloud', '12345', 'eu01xx-license', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('eu');
  });

  it('does not select staging when the word "staging" is typed interactively', async () => {
    // Staging is intentionally unreachable from the interactive prompt — neither
    // by number nor by typing the keyword. Falls back to the US default, same
    // as any other unrecognized input.
    answers('cloud', '12345', 'NRLIC-test', 'staging', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(Object.keys(written)).not.toContain('collectorHost');
  });

  it('keeps an existing staging host on a blank environment answer', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ collectorHost: 'staging' }));
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('staging');
  });

  it('moves an existing staging host to a region chosen in the menu', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ collectorHost: 'staging' }));
    answers('cloud', '12345', 'NRLIC-test', 'eu', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('eu');
  });

  it('--staging flag pre-selects staging and skips the environment question', async () => {
    // One fewer prompt than the interactive flow above — no environment
    // question is asked at all.
    answers('cloud', '12345', 'NRLIC-test', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard({ staging: true });

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('staging');

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('--staging flag');
    expect(output).not.toContain('Which environment?');
  });

  it('writes collectorHost gov when FedRAMP selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'gov', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('gov');
  });

  it('writes collectorHost jp when Japan environment selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'jp', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('jp');
  });

  it('defaults to jp when license key starts with jp', async () => {
    answers('cloud', '12345', 'jpxx-license', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.collectorHost).toBe('jp');
  });

  it('includes --eu in deploy commands when EU is selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'eu', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('--eu');
  });

  it('includes --staging in deploy commands when the --staging flag was used', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard({ staging: true });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('--staging');
  });

  it('never prints "Staging" in the interactive environment menu', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('Staging');
  });

  it('includes --jp in deploy commands when Japan is selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'jp', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('--jp');
  });

  it('does not include --eu, --staging, or --jp in deploy commands when US is selected', async () => {
    answers('cloud', '12345', 'NRLIC-test', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('--eu');
    expect(output).not.toContain('--staging');
    expect(output).not.toContain('--jp');
  });

  it('falls back to default env on unrecognized input rather than silently picking staging', async () => {
    // Typo or garbage input should not silently route to staging
    answers('cloud', '12345', 'NRLIC-test', 'nope', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    // Default for a non-prefixed key is 'us', so collectorHost should be absent (null → omitted)
    expect(Object.keys(written)).not.toContain('collectorHost');
  });

  it('writes nrApiKey when provided', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', 'NRAK-abc123', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.nrApiKey).toBe('NRAK-abc123');
  });

  it('omits nrApiKey when blank and no existing value', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(Object.keys(written)).not.toContain('nrApiKey');
  });

  it('preserves existing nrApiKey when prompt is blank', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing', nrApiKey: 'NRAK-kept' }),
    );
    // Existing config has no mode → defaults to local, but force cloud here by providing
    // explicit mode answer so credential prompts fire. Blank nrApiKey → keep existing.
    answers('cloud', '', '', 'us', '', '', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.nrApiKey).toBe('NRAK-kept');
  });

  it('warns when eu01 license key is used with a non-EU environment', async () => {
    answers('cloud', '12345', 'eu01xx-license', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('EU key');
    expect(output).toContain('US');
  });

  it('warns when us01 license key is used with EU environment', async () => {
    answers('cloud', '12345', 'us01xx-license', 'eu', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('US key');
    expect(output).toContain('EU');
  });

  it('warns when jp license key is used with a non-JP environment', async () => {
    answers('cloud', '12345', 'jpxx-license', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('JP key');
    expect(output).toContain('US');
  });

  it('does not warn when license key prefix matches selected environment', async () => {
    answers('cloud', '12345', 'eu01xx-license', 'eu', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('⚠');
  });

  it('does not warn for legacy keys with no region prefix', async () => {
    answers('cloud', '12345', 'NRLIC-legacykey', 'staging', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('⚠');
  });

  it('does not prompt for environment or nrApiKey in local mode', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    const promptMessages = mockRl.question.mock.calls.map((c) => String(c[0]).toLowerCase());
    expect(promptMessages.some((m) => m.includes('environment'))).toBe(false);
    expect(promptMessages.some((m) => m.includes('api key'))).toBe(false);
  });

  it('prints ✓ when license key and API key are both valid', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true, detail: 'dev@example.com' });
    answers('cloud', '12345', 'NRLIC-test', '', 'NRAK-abc', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('✓ License key: OK');
    expect(output).toContain('✓ API key: OK (dev@example.com)');
  });

  it('prints ✗ when license key is unauthorized', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({
      valid: false,
      reason: 'unauthorized',
    });
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('✗ License key: unauthorized');
  });

  it('prints ✗ when API key is unauthorized', async () => {
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: false, reason: 'unauthorized' });
    answers('cloud', '12345', 'NRLIC-test', '', 'NRAK-bad', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('✗ API key: unauthorized');
  });

  it('prints ⚠ when license key check times out', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({
      valid: false,
      reason: 'timeout',
      detail: 'no response within 5000ms',
    });
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('⚠ License key: could not reach NR ingest API');
  });

  it('prints ⚠ "unexpected response" when license key check returns a server error', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({
      valid: false,
      reason: 'server-error',
      detail: 'HTTP 500',
    });
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('⚠ License key: unexpected response (HTTP 500) — proceeding anyway');
  });

  it('prints ⚠ "unexpected response" when API key check returns a server error', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({
      valid: false,
      reason: 'server-error',
      detail: 'HTTP 500',
    });
    answers('cloud', '12345', 'NRLIC-test', '', 'NRAK-bad', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('⚠ API key: unexpected response (HTTP 500) — proceeding anyway');
  });

  it('skips API key validation when no API key is set', async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    expect(mockedKeyValidator.validateApiKey).not.toHaveBeenCalled();
  });

  it('does not validate in local mode', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    expect(mockedKeyValidator.validateLicenseKey).not.toHaveBeenCalled();
    expect(mockedKeyValidator.validateApiKey).not.toHaveBeenCalled();
  });

  it('uses email local-part from API key validation as default developer name', async () => {
    mockedKeyValidator.validateApiKey.mockResolvedValue({
      valid: true,
      detail: 'jane.smith@example.com',
    });
    // Developer name answer is blank → should fall back to email local-part
    answers('cloud', '12345', 'NRLIC-test', '', 'NRAK-abc', '', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.developer).toBe('jane_smith');
  });

  it('prefers existing developer name over email local-part', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing', developer: 'the_dev' }),
    );
    mockedKeyValidator.validateApiKey.mockResolvedValue({
      valid: true,
      detail: 'other@example.com',
    });
    answers('cloud', '', '', 'us', 'NRAK-abc', '', '', '', '', '', 'n');

    await runSetupWizard();

    const writtenJson = mockedFs.writeFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(writtenJson) as Record<string, unknown>;
    expect(written.developer).toBe('the_dev');
  });

  it('shows the license key hint when already set', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKey: 'NRLIC-existing' }),
    );
    answers('cloud', '', '', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const promptMessages = mockRl.question.mock.calls.map((c) => String(c[0]));
    const licensePrompt = promptMessages.find((m) => m.toLowerCase().includes('license key'));
    expect(licensePrompt).toContain('already set');
  });
});

// ---------------------------------------------------------------------------
// WSL CC-mode selection in the hook install step
// ---------------------------------------------------------------------------
describe('setupWizard WSL CC-mode selection', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const savedPlatform = process.platform;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
    // Linux platform avoids the macOS-only daemon and schedule prompts.
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    mockedPlatform.isWsl.mockReturnValue(true);
    // Default: Windows home is resolvable (needed for wslChoice='1' tests).
    mockedPlatform.resolveWindowsHome.mockReturnValue('/mnt/c/Users/testuser');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    process.exitCode = undefined;
  });

  // Answer order for cloud mode + WSL + installHooks='y':
  // mode, accountId, licenseKey, environment, nrApiKey, developer, teamId, projectId,
  // repoUrlEnabled, sessionBudget, installHooks='y', wslChoice
  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it("calls runInstallCli with ['install', '--windows-cc'] when wslChoice is '1'", async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y', '1');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--windows-cc']);
  });

  it("calls runInstallCli with ['install', '--linux-cc'] when wslChoice is '2'", async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y', '2');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--linux-cc']);
  });

  it("calls runInstallCli with ['install', '--linux-cc'] when wslChoice is empty (press Enter)", async () => {
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y', '');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--linux-cc']);
  });

  it('skips hook install (does not fall back to --linux-cc) when wslChoice is 1 but Windows home cannot be resolved', async () => {
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    // Trailing 'n' declines the (unconditional, WSL-independent) Copilot
    // hooks question — otherwise the exhausted-answers default ('' = yes)
    // would trigger a second, unrelated runInstallCli call here.
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y', '1', 'n');

    await runSetupWizard();

    // Must NOT install with --linux-cc — that would silently write wsl-linux-cc as the
    // saved platform, corrupting Windows CC intent on all future bare installs.
    expect(mockedCli.runInstallCli).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Windows home directory could not be resolved');
    expect(output).toContain('preflight install --windows-cc');
  });

  it('does not print "Hooks installed." when runInstallCli rejects', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedCli.runInstallCli.mockRejectedValueOnce(new Error('hook install failed'));
    mockedCli.verifyBinaryOnPath.mockReturnValue(true);
    // Non-WSL cloud sequence through the hooks-install step:
    // mode, accountId, licenseKey, environment, nrApiKey, developer, teamId, projectId,
    // repoUrlEnabled, sessionBudget, installHooks='y'
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('Hooks installed.');
    expect(process.exitCode).toBe(1);
  });

  it('prints the PATH warning at the hooks-install step when verifyBinaryOnPath returns false', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedCli.runInstallCli.mockResolvedValueOnce(undefined);
    mockedCli.verifyBinaryOnPath.mockReturnValue(false);
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'y');

    await runSetupWizard();

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('is not on your PATH');
    expect(output).toContain('npm install -g @newrelic/preflight');
  });
});

// ---------------------------------------------------------------------------
// Step 6c: Copilot hooks install (always asked, independent of mode/WSL)
// ---------------------------------------------------------------------------
describe('setupWizard Copilot hooks install step', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const savedPlatform = process.platform;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    mockedPlatform.isWsl.mockReturnValue(false);
    // Linux (non-macOS) avoids the daemon/schedule prompts that would
    // otherwise follow the Copilot question in this sequence.
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    process.exitCode = undefined;
  });

  // Local mode order up through this step:
  // mode, developer, teamId, projectId, repoUrlEnabled, sessionBudget,
  // dashboardPort, copyStarterRules, installHooks, installCopilotHooks
  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      isRetentionPrompt(prompt) ? '' : (values[i++] ?? ''),
    );
  }

  it('accepts the default (Enter) and runs the Copilot installer', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', '');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--copilot']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Copilot hooks installed.');
  });

  it("does not run the Copilot installer when the user answers 'n'", async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'n');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).not.toHaveBeenCalled();
  });

  it("does not run the Copilot installer when the user answers 'no'", async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'no');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).not.toHaveBeenCalled();
  });

  it('passes --license-key/--account-id in cloud mode so copilot mcp add gets real credentials', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
    // cloud mode order: mode, accountId, licenseKey, environment, nrApiKey,
    // developer, teamId, projectId, repoUrlEnabled, sessionBudget, installHooks, installCopilotHooks
    answers('cloud', '12345', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n', 'y');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith([
      'install',
      '--copilot',
      '--license-key',
      'NRLIC-test',
      '--account-id',
      '12345',
    ]);
  });

  it('passes --license-key without --account-id when the account ID was skipped', async () => {
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
    answers('cloud', '', 'NRLIC-test', '', '', 'tester', '', '', '', '', 'n', 'y');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith([
      'install',
      '--copilot',
      '--license-key',
      'NRLIC-test',
    ]);
  });

  it('does not pass credentials in local mode (none were collected)', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'y');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--copilot']);
  });

  it('sets exitCode=1 but continues the wizard when runInstallCli rejects', async () => {
    mockedCli.runInstallCli.mockRejectedValueOnce(new Error('copilot install failed'));
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'y');

    await runSetupWizard();

    expect(process.exitCode).toBe(1);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('Copilot hooks installed.');
    // The wizard reached its final summary rather than crashing.
    expect(output).toContain('Setup complete');
  });

  it('is asked independently of the Claude hooks answer', async () => {
    // Decline Claude hooks ('n' at installHooks) but accept Copilot ('y').
    answers('local', 'tester', '', '', '', '', '', 'n', 'n', 'y');

    await runSetupWizard();

    expect(mockedCli.runInstallCli).toHaveBeenCalledTimes(1);
    expect(mockedCli.runInstallCli).toHaveBeenCalledWith(['install', '--copilot']);
  });
});

describe('setupWizard macOS Keychain offer', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };
  const prompts: string[] = [];

  const LICENSE_CMD = ['/usr/bin/security', 'find-generic-password', '-s', 'lic', '-a', 'u', '-w'];
  const API_CMD = ['/usr/bin/security', 'find-generic-password', '-s', 'api', '-a', 'u', '-w'];

  beforeEach(() => {
    jest.clearAllMocks();
    prompts.length = 0;
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    delete process.env.NEW_RELIC_API_KEY;
    delete process.env.NEW_RELIC_LICENSE_KEY;
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
    mockedKeychain.isKeychainSupported.mockReturnValue(true);
    mockedKeychain.storeInKeychain.mockImplementation((field: unknown) =>
      field === 'licenseKey' ? LICENSE_CMD : API_CMD,
    );
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    mockedKeychain.isKeychainSupported.mockReturnValue(false);
  });

  function answers(...values: string[]): void {
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) => {
      prompts.push(String(prompt));
      return isRetentionPrompt(prompt) ? '' : (values[i++] ?? '');
    });
  }

  function written(): Record<string, unknown> {
    return JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<string, unknown>;
  }

  // Order: mode, accountId, licenseKey, keychain(license), environment, nrApiKey,
  //        keychain(api, only when a key was entered), developer, teamId, projectId,
  //        repoUrlEnabled, sessionBudget, installHooks
  it('writes licenseKeyCommand and no plaintext key when accepted', async () => {
    answers('cloud', '12345', 'NRLIC-secret', 'y', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    expect(mockedKeychain.storeInKeychain).toHaveBeenCalledWith('licenseKey', 'NRLIC-secret');
    const config = written();
    expect(config.licenseKeyCommand).toEqual(LICENSE_CMD);
    expect(config).not.toHaveProperty('licenseKey');
    expect(JSON.stringify(config)).not.toContain('NRLIC-secret');
  });

  it('keeps the plaintext key when declined', async () => {
    answers('cloud', '12345', 'NRLIC-secret', 'n', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();
    expect(prompts.filter((p) => p.includes('Keychain'))).toHaveLength(1);

    expect(mockedKeychain.storeInKeychain).not.toHaveBeenCalled();
    const config = written();
    expect(config.licenseKey).toBe('NRLIC-secret');
    expect(config).not.toHaveProperty('licenseKeyCommand');
  });

  it('defaults to declining', async () => {
    answers('cloud', '12345', 'NRLIC-secret', '', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();
    expect(prompts.filter((p) => p.includes('Keychain'))).toHaveLength(1);

    expect(mockedKeychain.storeInKeychain).not.toHaveBeenCalled();
    expect(written().licenseKey).toBe('NRLIC-secret');
  });

  it('stores the API key too and writes nrApiKeyCommand', async () => {
    answers(
      'cloud',
      '12345',
      'NRLIC-secret',
      'y',
      'us',
      'NRAK-secret',
      'y',
      'tester',
      '',
      '',
      '',
      '',
      'n',
    );

    await runSetupWizard();

    expect(mockedKeychain.storeInKeychain).toHaveBeenCalledWith('nrApiKey', 'NRAK-secret');
    const config = written();
    expect(config.nrApiKeyCommand).toEqual(API_CMD);
    expect(config).not.toHaveProperty('nrApiKey');
    expect(JSON.stringify(config)).not.toContain('NRAK-secret');
  });

  it('falls back to plaintext and says so when the Keychain write fails', async () => {
    mockedKeychain.storeInKeychain.mockImplementation(() => {
      throw new Error('security add-generic-password failed');
    });
    answers('cloud', '12345', 'NRLIC-secret', 'y', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const config = written();
    expect(config.licenseKey).toBe('NRLIC-secret');
    expect(config).not.toHaveProperty('licenseKeyCommand');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Could not store the license key in the Keychain');
    expect(output).not.toContain('NRLIC-secret');
  });

  it('does not ask when the Keychain is not available', async () => {
    mockedKeychain.isKeychainSupported.mockReturnValue(false);
    answers('cloud', '12345', 'NRLIC-secret', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    expect(prompts.some((p) => p.includes('Keychain'))).toBe(false);
    expect(written().licenseKey).toBe('NRLIC-secret');
  });

  it('does not ask in local mode', async () => {
    answers('local', 'tester', '', '', '', '', '', 'n', 'n');

    await runSetupWizard();

    expect(prompts.some((p) => p.includes('Keychain'))).toBe(false);
  });

  it('keeps an existing licenseKeyCommand when the key prompt is left blank', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({
        accountId: '12345',
        licenseKeyCommand: [process.execPath, '-e', 'process.stdout.write("NRLIC-from-cmd")'],
      }),
    );
    answers('cloud', '', '', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    expect(mockedKeyValidator.validateLicenseKey).toHaveBeenCalledWith(
      expect.objectContaining({ licenseKey: 'NRLIC-from-cmd' }),
    );
    expect(prompts.some((p) => p.includes('Keychain'))).toBe(false);
    const config = written();
    expect(config).toHaveProperty('licenseKeyCommand');
    expect(config).not.toHaveProperty('licenseKey');
  });

  it('drops a stale licenseKeyCommand when a new plaintext key is typed', async () => {
    mockedFs.readFileSync.mockReturnValue(
      JSON.stringify({ accountId: '12345', licenseKeyCommand: LICENSE_CMD }),
    );
    answers('cloud', '', 'NRLIC-new', 'n', 'us', '', 'tester', '', '', '', '', 'n');

    await runSetupWizard();

    const config = written();
    expect(config.licenseKey).toBe('NRLIC-new');
    expect(config).not.toHaveProperty('licenseKeyCommand');
  });

  describe('with an existing nrApiKeyCommand', () => {
    const NODE_CMD = [process.execPath, '-e', 'process.stdout.write("NRAK-from-cmd")'];

    afterEach(() => {
      delete process.env.NEW_RELIC_API_KEY;
    });

    function seed(extra: Record<string, unknown> = {}): void {
      mockedFs.readFileSync.mockReturnValue(
        JSON.stringify({
          accountId: '12345',
          licenseKey: 'NRLIC-existing',
          nrApiKeyCommand: NODE_CMD,
          ...extra,
        }),
      );
    }

    it('keeps the command on a blank answer even when NEW_RELIC_API_KEY is set', async () => {
      process.env.NEW_RELIC_API_KEY = 'NRAK-env';
      seed();
      answers('cloud', '', '', 'n', 'us', '', 'tester', '', '', '', '', 'n');

      await runSetupWizard();

      expect(mockedKeyValidator.validateApiKey).toHaveBeenCalledWith(
        expect.objectContaining({ nrApiKey: 'NRAK-from-cmd' }),
      );
      expect(prompts.filter((p) => p.includes('Keychain'))).toHaveLength(1);
      expect(prompts.some((p) => p.includes('set by nrApiKeyCommand'))).toBe(true);
      const config = written();
      expect(config.nrApiKeyCommand).toEqual(NODE_CMD);
      expect(config).not.toHaveProperty('nrApiKey');
    });

    it('keeps the command over a stale plaintext nrApiKey in the file', async () => {
      seed({ nrApiKey: 'NRAK-stale' });
      answers('cloud', '', '', 'n', 'us', '', 'tester', '', '', '', '', 'n');

      await runSetupWizard();

      const config = written();
      expect(config.nrApiKeyCommand).toEqual(NODE_CMD);
      expect(config).not.toHaveProperty('nrApiKey');
    });

    it('replaces the command when a new key is typed', async () => {
      seed();
      answers('cloud', '', '', 'n', 'us', 'NRAK-new', 'n', 'tester', '', '', '', '', 'n');

      await runSetupWizard();

      const config = written();
      expect(config.nrApiKey).toBe('NRAK-new');
      expect(config).not.toHaveProperty('nrApiKeyCommand');
    });
  });
});

// ---------------------------------------------------------------------------
// Retention preset step and --retention flag
// ---------------------------------------------------------------------------
describe('setupWizard retention preset', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let mockRl: { question: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRl = { question: jest.fn(), close: jest.fn() };
    mockedPrompts.createWizardPrompts.mockReturnValue(scriptedPrompts(mockRl));
    mockedFs.mkdirSync.mockReturnValue(undefined);
    mockedFs.writeFileSync.mockReturnValue(undefined);
    mockedFs.readFileSync.mockReturnValue('{}');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    delete process.env.NEW_RELIC_API_KEY;
    mockedKeyValidator.validateLicenseKey.mockResolvedValue({ valid: true });
    mockedKeyValidator.validateApiKey.mockResolvedValue({ valid: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    delete process.env.NEW_RELIC_API_KEY;
  });

  // Local mode, Enter on every optional question, copy alerts declined, hooks declined.
  // The retention prompt is answered by `retentionAnswer`, never by a positional slot.
  function answersWithRetention(retentionAnswer: string): void {
    const values = ['local', 'tester', '', '', '', '', '', 'n', 'n'];
    let i = 0;
    mockRl.question.mockImplementation(async (prompt: unknown) =>
      String(prompt).includes('Retention policy') ? retentionAnswer : (values[i++] ?? ''),
    );
  }

  function promptsAsked(): string[] {
    return mockRl.question.mock.calls.map((c: unknown[]) => String(c[0]));
  }

  function outputText(): string {
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  function writtenConfig(): Record<string, unknown> {
    return JSON.parse(mockedFs.writeFileSync.mock.calls[0][1] as string) as Record<string, unknown>;
  }

  it('--retention skips the question and writes the named preset', async () => {
    answersWithRetention('');

    await runSetupWizard({ retention: 'soc2-audit' });

    expect(promptsAsked().some((p) => p.includes('Retention policy'))).toBe(false);
    expect(outputText()).toContain('Retention: soc2-audit (--retention flag)');
    expect(writtenConfig().retentionPolicy).toBe('soc2-audit');
  });

  it('lists every preset with its day count when the question is asked', async () => {
    answersWithRetention('');

    await runSetupWizard();

    const output = outputText();
    expect(output).toMatch(/gdpr-minimisation\s+30 days/);
    expect(output).toMatch(/soc2-audit\s+365 days/);
    expect(output).toMatch(/hipaa-audit\s+2190 days/);
    expect(output).toMatch(/minimal\s+7 days/);
    expect(output).toMatch(/default\s+90 days/);
  });

  it('asks the question after the budget and before the dashboard port', async () => {
    answersWithRetention('');

    await runSetupWizard();

    const prompts = promptsAsked();
    const budget = prompts.findIndex((p) => p.includes('Session budget'));
    const retention = prompts.findIndex((p) => p.includes('Retention policy'));
    const port = prompts.findIndex((p) => p.includes('Dashboard port'));
    expect(budget).toBeGreaterThanOrEqual(0);
    expect(retention).toBe(budget + 1);
    expect(port).toBe(retention + 1);
  });

  it('Enter on a config with no preset leaves retentionPolicy unset', async () => {
    answersWithRetention('');

    await runSetupWizard();

    expect(writtenConfig()).not.toHaveProperty('retentionPolicy');
  });

  it('typing default writes it', async () => {
    answersWithRetention('default');

    await runSetupWizard();

    expect(writtenConfig().retentionPolicy).toBe('default');
  });

  it('a typed name is matched ignoring case and surrounding spaces', async () => {
    answersWithRetention('  HIPAA-Audit ');

    await runSetupWizard();

    expect(writtenConfig().retentionPolicy).toBe('hipaa-audit');
  });

  it('Enter keeps the retentionPolicy already in the config', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retentionPolicy: 'minimal' }));
    answersWithRetention('');

    await runSetupWizard();

    expect(writtenConfig().retentionPolicy).toBe('minimal');
  });

  it('Enter normalises a differently-cased retentionPolicy already in the config', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retentionPolicy: 'SOC2-Audit' }));
    answersWithRetention('');

    await runSetupWizard();

    expect(outputText()).not.toContain('unrecognised retentionPolicy');
    expect(writtenConfig().retentionPolicy).toBe('soc2-audit');
  });

  it('a typed preset name is written', async () => {
    answersWithRetention('gdpr-minimisation');

    await runSetupWizard();

    expect(writtenConfig().retentionPolicy).toBe('gdpr-minimisation');
  });

  it('an unknown typed name warns and leaves an unset policy unset', async () => {
    answersWithRetention('gdpr');

    await runSetupWizard();

    expect(outputText()).toContain('Unknown retention policy "gdpr" — leaving it unset');
    expect(writtenConfig()).not.toHaveProperty('retentionPolicy');
  });

  it('an unknown typed name keeps the preset already in the config', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retentionPolicy: 'minimal' }));
    answersWithRetention('gdpr');

    await runSetupWizard();

    expect(outputText()).toContain('Unknown retention policy "gdpr" — keeping minimal');
    expect(writtenConfig().retentionPolicy).toBe('minimal');
  });

  it('Enter leaves an unrecognised retentionPolicy in the file and warns', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retentionPolicy: 'hipaa-audit-typo' }));
    answersWithRetention('');

    await runSetupWizard();

    expect(outputText()).toContain('unrecognised retentionPolicy ("hipaa-audit-typo")');
    expect(writtenConfig().retentionPolicy).toBe('hipaa-audit-typo');
  });

  it('Enter leaves an explicit retainSessionsDays alone and says it still wins', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: 30 }));
    answersWithRetention('');

    await runSetupWizard();

    expect(writtenConfig().retainSessionsDays).toBe(30);
    expect(outputText()).toContain(
      'config.json already sets retainSessionsDays (30 days). It is unchanged and takes precedence over any retentionPolicy.',
    );
  });

  it('--retention removes an explicit retainSessionsDays and says so', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: 30 }));
    answersWithRetention('');

    await runSetupWizard({ retention: 'soc2-audit' });

    const written = writtenConfig();
    expect(written).not.toHaveProperty('retainSessionsDays');
    expect(written.retentionPolicy).toBe('soc2-audit');
    expect(outputText()).toContain(
      'Removed retainSessionsDays (30 days) from config.json, so the soc2-audit preset sets retention.',
    );
    expect(outputText()).not.toContain('already sets retainSessionsDays');
  });

  it('a typed preset removes an explicit retainSessionsDays', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: 30 }));
    answersWithRetention('hipaa-audit');

    await runSetupWizard();

    expect(writtenConfig()).not.toHaveProperty('retainSessionsDays');
    expect(writtenConfig().retentionPolicy).toBe('hipaa-audit');
  });

  it('an unknown typed name keeps an explicit retainSessionsDays', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: 30 }));
    answersWithRetention('gdpr');

    await runSetupWizard();

    expect(writtenConfig().retainSessionsDays).toBe(30);
  });

  it('--retention removes an explicit null retainSessionsDays', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: null }));
    answersWithRetention('');

    await runSetupWizard({ retention: 'minimal' });

    expect(writtenConfig()).not.toHaveProperty('retainSessionsDays');
    expect(outputText()).toContain('Removed retainSessionsDays (disabled (null))');
  });

  it('Enter keeps an explicit null retainSessionsDays and reports it as disabled', async () => {
    mockedFs.readFileSync.mockReturnValue(JSON.stringify({ retainSessionsDays: null }));
    answersWithRetention('');

    await runSetupWizard();

    expect(writtenConfig().retainSessionsDays).toBeNull();
    expect(outputText()).toContain('retainSessionsDays (disabled (null))');
  });

  it('prints no retainSessionsDays note when the config does not set it', async () => {
    answersWithRetention('');

    await runSetupWizard();

    expect(outputText()).not.toContain('already sets retainSessionsDays');
    expect(writtenConfig()).not.toHaveProperty('retainSessionsDays');
  });
});

describe('buildConfig retentionPolicy', () => {
  const base = {
    accountId: '12345',
    licenseKey: 'lk',
    developer: 'dev',
    teamId: null,
    projectId: null,
    repoUrlEnabled: false,
    sessionBudgetUsd: null,
    mode: 'local' as const,
  };

  it('writes the chosen retentionPolicy', () => {
    const result = buildConfig({}, { ...base, retentionPolicy: 'hipaa-audit' });
    expect(result.retentionPolicy).toBe('hipaa-audit');
  });

  it('leaves an existing retentionPolicy alone when none is passed', () => {
    const result = buildConfig({ retentionPolicy: 'minimal' }, base);
    expect(result.retentionPolicy).toBe('minimal');
  });

  it('drops a file retainSessionsDays when retentionChosen is set', () => {
    const result = buildConfig(
      { retainSessionsDays: 30 },
      { ...base, retentionPolicy: 'soc2-audit', retentionChosen: true },
    );
    expect(result).not.toHaveProperty('retainSessionsDays');
    expect(result.retentionPolicy).toBe('soc2-audit');
  });

  it('never writes a retainSessionsDays of its own', () => {
    const result = buildConfig(
      { retainSessionsDays: 30 },
      { ...base, retentionPolicy: 'soc2-audit' },
    );
    expect(result.retainSessionsDays).toBe(30);
    expect(result.retentionPolicy).toBe('soc2-audit');
  });
});
