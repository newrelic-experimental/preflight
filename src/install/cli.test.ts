import { homedir } from 'node:os';
import { join } from 'node:path';
import * as fsMod from 'node:fs';
import * as childMod from 'node:child_process';

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

import type { DiagnosticCheck } from './diagnostics.js';
import * as diagnostics from './diagnostics.js';

jest.mock('node:fs', () => ({
  readFileSync: jest.fn(() => '{}'),
  writeFileSync: jest.fn(),
  mkdirSync: jest.fn(),
  existsSync: jest.fn(() => false),
  renameSync: jest.fn(),
  unlinkSync: jest.fn(),
  copyFileSync: jest.fn(),
  realpathSync: jest.fn((p: unknown) => p),
}));
jest.mock('node:child_process', () => ({
  execSync: jest.fn(),
  execFileSync: jest.fn(),
  spawn: jest.fn(() => ({ unref: jest.fn() })),
}));
jest.mock('./diagnostics.js', () => ({
  runDiagnostics: jest.fn(async () => []),
}));
jest.mock('../metrics/pricing-init.js', () => ({
  initModelPricing: jest.fn(),
}));
jest.mock('./schedule.js', () => ({
  installSchedule: jest.fn(),
  removeSchedule: jest.fn(() => false),
  getScheduleStatus: jest.fn(() => ({ installed: false, readable: false })),
  installDashboardDaemon: jest.fn(),
  removeDashboardDaemon: jest.fn(() => false),
  getDashboardDaemonStatus: jest.fn(() => ({ installed: false, readable: false })),
  resolveBinaryPath: jest.fn(() => '/usr/local/bin/preflight'),
  resolveNamedBinaryOnPath: jest.fn(() => null),
}));
jest.mock('./install-helper.js', () => ({
  mergeSettings: jest.fn((s: unknown) => s),
  removeSettings: jest.fn((s: unknown) => s),
  mergeMcpConfig: jest.fn((s: unknown) => s),
  removeMcpConfig: jest.fn((s: unknown) => s),
  detectSettingsPath: jest.fn(() => '/tmp/settings.json'),
  detectMcpConfigPath: jest.fn(() => '/tmp/mcp.json'),
  generateNrConfig: jest.fn(() => ({})),
}));
jest.mock('./copilot-install-helper.js', () => ({
  detectCopilotHooksPath: jest.fn(() => '/tmp/copilot-hooks.json'),
  detectVsCodeMcpPath: jest.fn(() => '/tmp/vscode-mcp.json'),
  detectVsCodeSettingsPath: jest.fn(() => '/tmp/vscode-settings.json'),
  mergeCopilotHooksFile: jest.fn((s: unknown) => s),
  removeCopilotHooksFile: jest.fn((s: unknown) => s),
  mergeVsCodeMcpConfig: jest.fn((s: unknown) => s),
  removeVsCodeMcpConfig: jest.fn((s: unknown) => s),
  mergeVsCodeSettings: jest.fn((s: unknown) => s),
  removeVsCodeHookFilesLocationsEntry: jest.fn((s: unknown) => s),
  applyHookCollisionFix: jest.fn(() => ({ applied: false, reason: 'claude-hooks-absent' })),
  installCopilotSdkExtension: jest.fn(() => ({ action: 'unchanged' })),
}));
jest.mock('../hooks/copilot-sdk-extension-health.js', () => ({
  copilotSdkExtensionInstallPath: jest.fn(() => '/tmp/copilot-extension/extension.mjs'),
}));
jest.mock('./platform.js', () => ({
  isWsl: jest.fn(() => false),
  resolveWindowsHome: jest.fn(() => null),
}));
jest.mock('node:readline/promises', () => ({
  createInterface: jest.fn(() => ({
    question: jest.fn(async () => 'y'),
    close: jest.fn(),
  })),
}));
jest.mock('../storage/index.js', () => ({
  LocalStore: jest.fn().mockImplementation(() => ({
    getLiveLocalDashboardProcess: jest.fn(() => null),
    listLocalInstances: jest.fn(() => []),
    gcDeadLocalInstances: jest.fn(() => 0),
    unregisterLocalInstance: jest.fn(),
  })),
}));
jest.mock('../config.js', () => ({
  ...(jest.requireActual('../config.js') as object),
  loadMcpConfig: jest.fn(),
}));
jest.mock('./setup-wizard.js', () => ({
  runSetupWizard: jest.fn(),
}));
jest.mock('./target-user.js', () => ({
  EXPLICIT_CREDENTIALS_ENV: 'PREFLIGHT_INSTALL_CREDENTIALS_EXPLICIT',
  lookupUser: jest.fn(),
  runInstallAsUser: jest.fn(() => 0),
}));

jest.mock('./claude-user-mcp.js', () => ({
  serverSpecFromMcpConfig: jest.fn(() => null),
  registerClaudeUserMcp: jest.fn(() => ({ status: 'cli-not-found' })),
  removeClaudeUserMcp: jest.fn(() => 'not-registered'),
  MANUAL_REMOVE_COMMAND: 'claude mcp remove --scope user newrelic-preflight',
  manualRegisterCommand: jest.fn(
    () => 'claude mcp add --scope user newrelic-preflight -- /usr/local/bin/preflight --stdio',
  ),
}));

import { LocalStore } from '../storage/index.js';
import * as scheduleMod from './schedule.js';
import * as platformMod from './platform.js';
import { runInstallCli } from './cli.js';
import { AmazonQAdapter, ClaudeCodeAdapter, PlatformRegistry } from '../platforms/index.js';
import * as installHelperMod from './install-helper.js';
import * as copilotInstallHelperMod from './copilot-install-helper.js';
import * as configMod from '../config.js';
import * as setupWizardMod from './setup-wizard.js';
import * as targetUserMod from './target-user.js';
import * as claudeUserMcpMod from './claude-user-mcp.js';
import * as pricingInitMod from '../metrics/pricing-init.js';

const mockedRunDiagnostics = diagnostics.runDiagnostics as jest.MockedFunction<
  typeof diagnostics.runDiagnostics
>;
const mockedInitModelPricing = pricingInitMod.initModelPricing as jest.MockedFunction<
  typeof pricingInitMod.initModelPricing
>;

const mockedSchedule = scheduleMod as unknown as {
  installSchedule: jest.Mock;
  removeSchedule: jest.Mock;
  getScheduleStatus: jest.Mock;
  installDashboardDaemon: jest.Mock;
  getDashboardDaemonStatus: jest.Mock;
  resolveBinaryPath: jest.Mock;
  resolveNamedBinaryOnPath: jest.Mock;
};
const mockedCopilotHelper = copilotInstallHelperMod as unknown as {
  detectCopilotHooksPath: jest.Mock;
  detectVsCodeMcpPath: jest.Mock;
  detectVsCodeSettingsPath: jest.Mock;
  mergeCopilotHooksFile: jest.Mock;
  removeCopilotHooksFile: jest.Mock;
  mergeVsCodeMcpConfig: jest.Mock;
  removeVsCodeMcpConfig: jest.Mock;
  mergeVsCodeSettings: jest.Mock;
  removeVsCodeHookFilesLocationsEntry: jest.Mock;
  applyHookCollisionFix: jest.Mock;
  installCopilotSdkExtension: jest.Mock;
};
const mockedPlatform = platformMod as unknown as {
  isWsl: jest.Mock;
  resolveWindowsHome: jest.Mock;
};
const mockedHelper = installHelperMod as unknown as {
  mergeSettings: jest.Mock;
  mergeMcpConfig: jest.Mock;
  detectSettingsPath: jest.Mock;
  detectMcpConfigPath: jest.Mock;
  generateNrConfig: jest.Mock;
};
const mockedClaudeUserMcp = claudeUserMcpMod as unknown as {
  serverSpecFromMcpConfig: jest.Mock;
  registerClaudeUserMcp: jest.Mock;
  removeClaudeUserMcp: jest.Mock;
};
const mockedTargetUser = targetUserMod as unknown as {
  lookupUser: jest.Mock;
  runInstallAsUser: jest.Mock;
};
const mockedConfig = configMod as unknown as { loadMcpConfig: jest.Mock };
const mockedSetupWizard = {
  runSetupWizard: setupWizardMod.runSetupWizard as jest.MockedFunction<
    typeof setupWizardMod.runSetupWizard
  >,
};

describe('schedule subcommand', () => {
  const mockedFsForSchedule = fsMod as unknown as {
    existsSync: jest.Mock;
    realpathSync: jest.Mock;
  };
  const mockedChildForSchedule = childMod as unknown as { execFileSync: jest.Mock };
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  const savedPlatform = process.platform;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mockedFsForSchedule.realpathSync.mockReturnValue('/home/user/preflight/dist/index.js');
    mockedFsForSchedule.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/preflight/package.json',
    );
    mockedChildForSchedule.execFileSync.mockReset();
    mockedChildForSchedule.execFileSync.mockReturnValue('/home/user/preflight');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    mockedFsForSchedule.existsSync.mockImplementation(() => false);
    mockedFsForSchedule.realpathSync.mockImplementation((p: unknown) => p);
    mockedChildForSchedule.execFileSync.mockReset();
  });

  function mockHomebrewEntryPoint(): void {
    const mFs = fsMod as unknown as { existsSync: jest.Mock; realpathSync: jest.Mock };
    mFs.realpathSync.mockReturnValue(
      '/opt/homebrew/Cellar/preflight/1.57.4/libexec/lib/node_modules/@newrelic/preflight/dist/index.js',
    );
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) ===
        '/opt/homebrew/Cellar/preflight/1.57.4/libexec/lib/node_modules/@newrelic/preflight/package.json',
    );
  }

  it('refuses --time on a Homebrew install and points at brew upgrade', async () => {
    mockHomebrewEntryPoint();
    await expect(runInstallCli(['schedule', '--time', '08:00'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('brew upgrade preflight');
    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('still allows --disable on a Homebrew install so an existing schedule can be removed', async () => {
    mockHomebrewEntryPoint();
    mockedSchedule.removeSchedule.mockReturnValue(true);
    await runInstallCli(['schedule', '--disable']);
    expect(mockedSchedule.removeSchedule).toHaveBeenCalled();
  });

  it('prints status when no flags given and no schedule installed', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: false, readable: false });
    await runInstallCli(['schedule']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('No auto-update schedule installed');
  });

  it('prints schedule time when already installed', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({
      installed: true,
      readable: true,
      hour: 9,
      minute: 30,
      binaryPath: '/usr/local/bin/preflight',
    });
    await runInstallCli(['schedule']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('09:30');
  });

  it('prints unreadable-plist message when schedule installed but plist unreadable', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, readable: false });
    await runInstallCli(['schedule']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('plist unreadable');
    expect(output).toContain('reinstall');
  });

  it('refuses --time on a package-manager install with the upgrade hint and does not install', async () => {
    mockedFsForSchedule.realpathSync.mockReturnValue(
      '/usr/local/lib/node_modules/@newrelic/preflight/dist/index.js',
    );
    mockedFsForSchedule.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/usr/local/lib/node_modules/@newrelic/preflight/package.json',
    );
    mockedChildForSchedule.execFileSync.mockImplementation(() => {
      throw new Error('not a repository');
    });
    await expect(runInstallCli(['schedule', '--time', '08:00'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('package manager');
    expect(output).toContain('npm install -g @newrelic/preflight@latest');
    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('still allows --disable on a package-manager install so a stale schedule can be removed', async () => {
    mockedFsForSchedule.realpathSync.mockReturnValue('/usr/local/lib/node_modules/p/dist/index.js');
    mockedChildForSchedule.execFileSync.mockImplementation(() => {
      throw new Error('not a repository');
    });
    mockedSchedule.removeSchedule.mockReturnValue(true);
    await runInstallCli(['schedule', '--disable']);
    expect(mockedSchedule.removeSchedule).toHaveBeenCalled();
  });

  it('installs schedule with --time 08:00', async () => {
    await runInstallCli(['schedule', '--time', '08:00']);
    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 8, 0);
  });

  it('replaces existing schedule without prompting when --time given', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, hour: 8, minute: 0 });
    await runInstallCli(['schedule', '--time', '09:30']);
    expect(mockedSchedule.installSchedule).toHaveBeenCalledWith('/usr/local/bin/preflight', 9, 30);
  });

  it('exits 1 when --time format is invalid', async () => {
    await expect(runInstallCli(['schedule', '--time', 'not-a-time'])).rejects.toThrow(
      'process.exit(1)',
    );
    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('exits 1 when hour > 23', async () => {
    await expect(runInstallCli(['schedule', '--time', '25:00'])).rejects.toThrow('process.exit(1)');
  });

  it('exits 1 when minute > 59', async () => {
    await expect(runInstallCli(['schedule', '--time', '08:60'])).rejects.toThrow('process.exit(1)');
  });

  it('exits 1 when binary not on PATH', async () => {
    mockedSchedule.resolveBinaryPath.mockReturnValue(null);
    await expect(runInstallCli(['schedule', '--time', '08:00'])).rejects.toThrow('process.exit(1)');
    expect(mockedSchedule.installSchedule).not.toHaveBeenCalled();
  });

  it('removes schedule with --disable', async () => {
    await runInstallCli(['schedule', '--disable']);
    expect(mockedSchedule.removeSchedule).toHaveBeenCalled();
  });

  it('prints confirmation when --disable and schedule was installed', async () => {
    mockedSchedule.removeSchedule.mockReturnValue(true);
    await runInstallCli(['schedule', '--disable']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Auto-update schedule removed');
  });

  it('exits 1 on non-macOS', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    await expect(runInstallCli(['schedule'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('macOS');
  });
});

describe('uninstall calls removeSchedule', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    process.exitCode = undefined;
  });

  it('calls removeSchedule during uninstall', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, readable: true });
    mockedSchedule.removeSchedule.mockReturnValue(true);
    await runInstallCli(['uninstall']);
    expect(mockedSchedule.removeSchedule).toHaveBeenCalled();
  });

  it('prints removal confirmation when plist existed', async () => {
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, readable: true });
    mockedSchedule.removeSchedule.mockReturnValue(true);
    await runInstallCli(['uninstall']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Auto-update schedule removed');
  });

  it('--yes skips the readline confirmation prompt', async () => {
    // Must have something to remove so the confirmation block is reached.
    mockedSchedule.getScheduleStatus.mockReturnValue({
      installed: true,
      readable: true,
      hour: 8,
      minute: 0,
    });
    mockedSchedule.removeSchedule.mockReturnValue(true);
    const rlMod = await import('node:readline/promises');
    const createInterfaceMock = rlMod.createInterface as jest.Mock;
    createInterfaceMock.mockClear();
    await runInstallCli(['uninstall', '--yes']);
    expect(createInterfaceMock).not.toHaveBeenCalled();
  });

  it('cancels without readline when stdin is not a TTY', async () => {
    const rlMod = await import('node:readline/promises');
    const createInterfaceMock = rlMod.createInterface as jest.Mock;
    createInterfaceMock.mockClear();
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      await runInstallCli(['uninstall']);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
    }
    expect(createInterfaceMock).not.toHaveBeenCalled();
    expect(stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('')).toContain(
      'non-interactive stdin',
    );
  });

  it('cancels without readline when isTTY is undefined (indeterminate state)', async () => {
    const rlMod = await import('node:readline/promises');
    const createInterfaceMock = rlMod.createInterface as jest.Mock;
    createInterfaceMock.mockClear();
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    try {
      await runInstallCli(['uninstall']);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }
    expect(createInterfaceMock).not.toHaveBeenCalled();
    expect(stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('')).toContain(
      'non-interactive stdin',
    );
  });

  it('user answers n at confirmation prompt → prints Uninstall cancelled with exitCode 1', async () => {
    // Need something installed so changeSummary is non-empty and the prompt is reached.
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, readable: true });
    const rlMod = await import('node:readline/promises');
    const createInterfaceMock = rlMod.createInterface as jest.Mock;
    // Use mockImplementationOnce so this override doesn't bleed into later describe blocks.
    createInterfaceMock.mockImplementationOnce(() => ({
      question: jest.fn(async () => 'n'),
      close: jest.fn(),
    }));

    await runInstallCli(['uninstall']);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Uninstall cancelled.');
    expect(process.exitCode).toBe(1);
  });

  it('uninstall --daemon removes daemon plist and prints completion message', async () => {
    const mockedRemoveDaemon = (scheduleMod as unknown as { removeDashboardDaemon: jest.Mock })
      .removeDashboardDaemon;
    mockedRemoveDaemon.mockReturnValue(true);
    const mockedGetDaemonStatus = (
      scheduleMod as unknown as { getDashboardDaemonStatus: jest.Mock }
    ).getDashboardDaemonStatus;
    mockedGetDaemonStatus.mockReturnValue({ installed: true, readable: true });
    // Default readline mock returns 'y' — confirmation proceeds automatically.

    await runInstallCli(['uninstall', '--daemon']);

    expect(mockedRemoveDaemon).toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Background dashboard daemon removed');
    expect(output).toContain('dashboard is now only available while Claude Code is running');
  });

  it('uninstall --daemon --yes skips confirmation prompt', async () => {
    const mockedRemoveDaemon = (scheduleMod as unknown as { removeDashboardDaemon: jest.Mock })
      .removeDashboardDaemon;
    mockedRemoveDaemon.mockReturnValue(true);
    const mockedGetDaemonStatus = (
      scheduleMod as unknown as { getDashboardDaemonStatus: jest.Mock }
    ).getDashboardDaemonStatus;
    mockedGetDaemonStatus.mockReturnValue({ installed: true, readable: true });
    const rlMod = await import('node:readline/promises');
    const createInterfaceMock = rlMod.createInterface as jest.Mock;
    createInterfaceMock.mockClear();

    await runInstallCli(['uninstall', '--daemon', '--yes']);

    expect(createInterfaceMock).not.toHaveBeenCalled();
    expect(mockedRemoveDaemon).toHaveBeenCalled();
  });

  it('uninstall --daemon when plist absent during removal prints already-absent message and exits 1', async () => {
    // TOCTOU: daemon installed at status-check time, plist vanishes before removal call.
    const mockedGetDaemonStatus = (
      scheduleMod as unknown as { getDashboardDaemonStatus: jest.Mock }
    ).getDashboardDaemonStatus;
    mockedGetDaemonStatus.mockReturnValue({ installed: true, readable: true });
    const mockedRemoveDaemon = (scheduleMod as unknown as { removeDashboardDaemon: jest.Mock })
      .removeDashboardDaemon;
    mockedRemoveDaemon.mockReturnValue(false);

    await runInstallCli(['uninstall', '--daemon']);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Background dashboard daemon already absent');
    expect(process.exitCode).toBe(1);
  });

  it('uninstall --daemon combined with --project exits 1 with flag conflict message', async () => {
    await expect(runInstallCli(['uninstall', '--daemon', '--project'])).rejects.toThrow(
      'process.exit(1)',
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('--daemon cannot be combined');
  });
});

describe('platform resolution via install', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    // Re-set return values reset by earlier tests (clearAllMocks doesn't undo mockReturnValue).
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    // Use HOME-based paths so writeJsonFile's symlink guard allows the writes.
    mockedHelper.detectSettingsPath.mockReturnValue(`${homedir()}/.claude/settings.json`);
    mockedHelper.detectMcpConfigPath.mockReturnValue(`${homedir()}/.mcp.json`);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('non-WSL install passes platform native to mergeSettings', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await runInstallCli(['install']);
    expect(mockedHelper.mergeSettings).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      platform: 'native',
    });
  });

  it('--windows-cc outside WSL exits 1 with clear message', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await expect(runInstallCli(['install', '--windows-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('only works inside WSL');
  });

  it('--linux-cc outside WSL exits 1', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await expect(runInstallCli(['install', '--linux-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('only works inside WSL');
  });

  it('--linux-cc on WSL passes platform wsl-linux-cc to mergeSettings', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    await runInstallCli(['install', '--linux-cc']);
    expect(mockedHelper.mergeSettings).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      platform: 'wsl-linux-cc',
    });
  });

  it('--windows-cc with no resolvable Windows home exits 1', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    await expect(runInstallCli(['install', '--windows-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Windows home directory could not be resolved');
  });

  it('--windows-cc on WSL with resolvable home passes platform wsl-windows-cc to mergeSettings', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    mockedPlatform.resolveWindowsHome.mockReturnValue('/mnt/c/Users/test');
    await runInstallCli(['install', '--windows-cc']);
    expect(mockedHelper.mergeSettings).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      platform: 'wsl-windows-cc',
    });
  });

  it('both flags together exits 1', async () => {
    await expect(runInstallCli(['install', '--windows-cc', '--linux-cc'])).rejects.toThrow(
      'process.exit(1)',
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('mutually exclusive');
  });

  it('WSL with no prior state defaults to Linux CC with info message', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    mockedPlatform.resolveWindowsHome.mockReturnValue('/mnt/c/Users/test');
    // existsSync returns false by default — no settings.json, no config.json
    await runInstallCli(['install']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Defaulting to Linux Claude Code mode');
    expect(mockedHelper.mergeSettings).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      platform: 'wsl-linux-cc',
    });
  });

  // Regression guard: the VS Code double-count fix must apply regardless of
  // which installer (Claude or Copilot) ran most recently — not just from
  // `preflight install --copilot`. See applyHookCollisionFix's own on-disk
  // checks in copilot-install-helper.ts for why this is safe to call
  // unconditionally even when Copilot was never installed.
  it('calls applyHookCollisionFix with claudeHooksJustInstalled, using the fixed desktop settings path', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await runInstallCli(['install']);
    expect(mockedCopilotHelper.applyHookCollisionFix).toHaveBeenCalledWith({
      claudeSettingsPath: `${homedir()}/.claude/settings.json`,
      copilotHooksPath: expect.anything(),
      vsCodeSettingsPath: expect.anything(),
      claudeHooksJustInstalled: true,
    });
  });

  it('prints the double-count-fix confirmation when applyHookCollisionFix applies it', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedCopilotHelper.applyHookCollisionFix.mockReturnValue({ applied: true });
    await runInstallCli(['install']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Disabled duplicate Claude-format hook reading in VS Code');
  });
});

describe('user-scope MCP registration', () => {
  const SPEC = { command: '/usr/local/bin/preflight', args: ['--stdio'] };
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;

  const output = (): string => stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedHelper.detectSettingsPath.mockReturnValue(`${homedir()}/.claude/settings.json`);
    mockedHelper.detectMcpConfigPath.mockReturnValue(`${homedir()}/.mcp.json`);
    mockedClaudeUserMcp.serverSpecFromMcpConfig.mockReturnValue(SPEC);
    mockedClaudeUserMcp.registerClaudeUserMcp.mockReturnValue({
      status: 'registered',
      cliPath: '/usr/local/bin/claude',
    });
    mockedClaudeUserMcp.removeClaudeUserMcp.mockReturnValue('not-registered');
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    process.exitCode = undefined;
  });

  it('registers the server at user scope on a user-scope install', async () => {
    await runInstallCli(['install']);
    expect(mockedClaudeUserMcp.registerClaudeUserMcp).toHaveBeenCalledWith(SPEC);
    expect(output()).toContain('MCP server registered at user scope');
  });

  it('reads the server spec from the merged MCP config it just wrote', async () => {
    const merged = {
      mcpServers: {
        'newrelic-preflight': { command: '/usr/local/bin/preflight', args: ['--stdio'] },
      },
    };
    mockedHelper.mergeMcpConfig.mockReturnValueOnce(merged);
    await runInstallCli(['install']);
    expect(mockedClaudeUserMcp.serverSpecFromMcpConfig).toHaveBeenCalledWith(merged);
  });

  it('does not register for a project-scope install', async () => {
    await runInstallCli(['install', '--project']);
    expect(mockedClaudeUserMcp.registerClaudeUserMcp).not.toHaveBeenCalled();
  });

  it('does not register when configuring the Windows app from WSL', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    mockedPlatform.resolveWindowsHome.mockReturnValue('/mnt/c/Users/test');
    await runInstallCli(['install', '--windows-cc']);
    expect(mockedClaudeUserMcp.registerClaudeUserMcp).not.toHaveBeenCalled();
  });

  it('registers for Linux Claude Code inside WSL', async () => {
    mockedPlatform.isWsl.mockReturnValue(true);
    await runInstallCli(['install', '--linux-cc']);
    expect(mockedClaudeUserMcp.registerClaudeUserMcp).toHaveBeenCalledWith(SPEC);
  });

  it('warns instead of registering when the merged config has no readable Preflight entry', async () => {
    mockedClaudeUserMcp.serverSpecFromMcpConfig.mockReturnValue(null);
    await runInstallCli(['install']);
    expect(mockedClaudeUserMcp.registerClaudeUserMcp).not.toHaveBeenCalled();
    expect(output()).toContain('Could not read the MCP server entry');
  });

  it('warns with the manual command when the Claude Code CLI is not found, and still succeeds', async () => {
    mockedClaudeUserMcp.registerClaudeUserMcp.mockReturnValue({ status: 'cli-not-found' });
    await runInstallCli(['install']);
    expect(output()).toContain('Claude Code CLI (`claude`) was not found');
    expect(output()).toContain(
      'claude mcp add --scope user newrelic-preflight -- /usr/local/bin/preflight --stdio',
    );
    expect(output()).not.toContain('MCP server registered at user scope');
  });

  it('says the previous entry is gone when replacing it failed after the remove', async () => {
    mockedClaudeUserMcp.registerClaudeUserMcp.mockReturnValue({
      status: 'failed',
      cliPath: '/usr/local/bin/claude',
      reason: 'spawnSync claude ETIMEDOUT',
      removedExisting: true,
    });
    await runInstallCli(['install']);
    expect(output()).toContain('The previous user-scope entry was removed');
    expect(output()).toContain('claude mcp add --scope user newrelic-preflight');
  });

  it('warns with the reason and the manual command when the CLI call fails', async () => {
    mockedClaudeUserMcp.registerClaudeUserMcp.mockReturnValue({
      status: 'failed',
      cliPath: '/usr/local/bin/claude',
      reason: 'claude exited 1',
      removedExisting: false,
    });
    await runInstallCli(['install']);
    expect(output()).toContain('Could not register the MCP server at user scope: claude exited 1');
    expect(output()).toContain('To register it by hand, run:');
    expect(output()).not.toContain('Once Claude Code is installed');
    expect(output()).toContain('claude mcp add --scope user newrelic-preflight');
  });

  describe('uninstall', () => {
    beforeEach(() => {
      // Give the confirmation block something to remove so the uninstall runs.
      mockedSchedule.getScheduleStatus.mockReturnValue({ installed: true, readable: true });
      mockedSchedule.removeSchedule.mockReturnValue(true);
    });

    afterEach(() => {
      mockedSchedule.getScheduleStatus.mockReturnValue({ installed: false, readable: false });
      mockedSchedule.removeSchedule.mockReturnValue(false);
    });

    it('removes the user-scope registration and says so', async () => {
      mockedClaudeUserMcp.removeClaudeUserMcp.mockReturnValue('removed');
      await runInstallCli(['uninstall', '--yes']);
      expect(mockedClaudeUserMcp.removeClaudeUserMcp).toHaveBeenCalled();
      expect(output()).toContain('Removed the user-scope MCP server registration');
    });

    it('points at the manual command when the CLI is not found and Preflight was installed', async () => {
      mockedClaudeUserMcp.removeClaudeUserMcp.mockReturnValue('cli-not-found');
      const mockedFs = fsMod as unknown as { existsSync: jest.Mock };
      mockedFs.existsSync.mockImplementation((p: unknown) => String(p).endsWith('.mcp.json'));
      try {
        await runInstallCli(['uninstall', '--yes']);
      } finally {
        mockedFs.existsSync.mockImplementation(() => false);
      }
      expect(output()).toContain('registration was not checked');
      expect(output()).toContain('claude mcp remove --scope user newrelic-preflight');
    });

    it('stays silent when there was no user-scope registration', async () => {
      await runInstallCli(['uninstall', '--yes']);
      expect(mockedClaudeUserMcp.removeClaudeUserMcp).toHaveBeenCalled();
      expect(output()).not.toContain('user-scope MCP server registration');
    });

    it('leaves the user-scope registration alone for a project-scope uninstall', async () => {
      await runInstallCli(['uninstall', '--project', '--yes']);
      expect(mockedClaudeUserMcp.removeClaudeUserMcp).not.toHaveBeenCalled();
    });

    it('leaves the user-scope registration alone for a Windows-app uninstall from WSL', async () => {
      mockedPlatform.isWsl.mockReturnValue(true);
      mockedPlatform.resolveWindowsHome.mockReturnValue('/mnt/c/Users/test');
      await runInstallCli(['uninstall', '--windows-cc', '--yes']);
      expect(mockedClaudeUserMcp.removeClaudeUserMcp).not.toHaveBeenCalled();
    });

    it('lists the user-scope removal in the confirmation summary when an MCP config exists', async () => {
      const mockedFs = fsMod as unknown as { existsSync: jest.Mock };
      mockedFs.existsSync.mockImplementation((p: unknown) => String(p).endsWith('.mcp.json'));
      try {
        await runInstallCli(['uninstall', '--yes']);
      } finally {
        mockedFs.existsSync.mockImplementation(() => false);
      }
      expect(output()).toContain('Remove the user-scope MCP server registration');
    });

    it('does not list the user-scope removal when there is no MCP config', async () => {
      await runInstallCli(['uninstall', '--yes']);
      expect(output()).not.toContain('Remove the user-scope MCP server registration');
    });
  });
});

describe('platform resolution via uninstall', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('--windows-cc outside WSL exits 1', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await expect(runInstallCli(['uninstall', '--windows-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('only works inside WSL');
  });

  it('--linux-cc outside WSL exits 1', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    await expect(runInstallCli(['uninstall', '--linux-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('only works inside WSL');
  });

  it('--windows-cc and --linux-cc together exits 1', async () => {
    await expect(runInstallCli(['uninstall', '--windows-cc', '--linux-cc'])).rejects.toThrow(
      'process.exit(1)',
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('mutually exclusive');
  });
});

// ---------------------------------------------------------------------------
// Platform transition matrix — install/uninstall sequences and savedPlatform
// ---------------------------------------------------------------------------

const WINDOWS_HOME = '/mnt/c/Users/test';

type MockedFs = {
  readFileSync: jest.Mock;
  writeFileSync: jest.Mock;
  existsSync: jest.Mock;
};

function findConfigWrite(mockedFs: MockedFs): Record<string, unknown> | null {
  const call = mockedFs.writeFileSync.mock.calls.find((c: unknown[]) =>
    String(c[0]).endsWith('config.json.tmp'),
  );
  return call ? (JSON.parse(String(call[1])) as Record<string, unknown>) : null;
}

describe('platform transition matrix', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let mFs: MockedFs;

  beforeEach(() => {
    jest.clearAllMocks();
    mFs = fsMod as unknown as MockedFs;
    // Re-arm fs implementations: clearAllMocks() clears call records but not implementations,
    // so a test that sets a custom mock would bleed into the next test without these resets.
    (fsMod as unknown as { existsSync: jest.Mock }).existsSync.mockImplementation(() => false);
    mFs.readFileSync.mockImplementation(() => '{}');
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: false, readable: false });
    mockedSchedule.removeSchedule.mockReturnValue(false);
    // Re-arm daemon mocks — clearAllMocks() clears call records but not mockReturnValue
    // overrides, so tests that set installed:true would bleed into later tests and trigger
    // the TOCTOU throw path in handleUninstall, causing anyFailed=true.
    (
      scheduleMod as unknown as { getDashboardDaemonStatus: jest.Mock }
    ).getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    (
      scheduleMod as unknown as { removeDashboardDaemon: jest.Mock }
    ).removeDashboardDaemon.mockReturnValue(false);
    mockedHelper.detectSettingsPath.mockReturnValue(`${homedir()}/.claude/settings.json`);
    mockedHelper.detectMcpConfigPath.mockReturnValue(`${homedir()}/.mcp.json`);
    mockedPlatform.isWsl.mockReturnValue(true);
    mockedPlatform.resolveWindowsHome.mockReturnValue(WINDOWS_HOME);
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    process.exitCode = undefined;
  });

  // After bare uninstall of a wsl-linux-cc user, the Windows settings.json still exists
  // on disk (removeSettings strips hooks but leaves the file). A bare re-install must
  // NOT use existsSync(settings.json) as evidence of Windows CC intent — it should
  // default to wsl-linux-cc (the safe default).
  it('bare install with no savedPlatform but Windows settings.json on disk defaults to wsl-linux-cc', async () => {
    mFs.readFileSync.mockReturnValue('{}'); // no savedPlatform
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === join(WINDOWS_HOME, '.claude', 'settings.json'),
    );

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-linux-cc');
  });

  // --linux-cc is a targeted "clean Linux paths" command — it must not touch the
  // saved platform, so a wsl-windows-cc record must survive the operation.
  it('--linux-cc uninstall does not erase savedPlatform when it was wsl-windows-cc', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));

    await runInstallCli(['uninstall', '--linux-cc']);

    // Any write to config.json must preserve platformTarget (or there must be no write at all).
    const configWrites = mFs.writeFileSync.mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith('config.json.tmp'),
    );
    const erasedPlatform = configWrites.some((c: unknown[]) => {
      const written = JSON.parse(String(c[1])) as Record<string, unknown>;
      return !('platformTarget' in written);
    });
    expect(erasedPlatform).toBe(false);
  });

  // --windows-cc uninstall clears savedPlatform (not writes wsl-linux-cc) so the
  // user's repair-cycle intent is preserved: they must explicitly pass --windows-cc
  // on reinstall, rather than having the wrong platform silently baked in.
  it('--windows-cc uninstall clears platformTarget and prints reinstall reminder', async () => {
    mockedHelper.detectSettingsPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.claude/settings.json` : `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectMcpConfigPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.mcp.json` : `${homedir()}/.mcp.json`,
    );
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));
    // Simulate that config.json and the Windows-side settings file exist.
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === join(WINDOWS_HOME, '.claude', 'settings.json'),
    );

    await runInstallCli(['uninstall', '--windows-cc']);

    // clearSavedPlatform() strips platformTarget — next bare install re-detects from scratch.
    const written = findConfigWrite(mFs);
    expect(written).not.toBeNull();
    expect(written?.platformTarget).toBeUndefined();
    // Remind the user how to get Windows CC back after uninstall.
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('preflight install --windows-cc');
  });

  // Regression guard: bare uninstall of wsl-windows-cc must clear savedPlatform.
  it('bare uninstall of wsl-windows-cc clears platformTarget', async () => {
    mockedHelper.detectSettingsPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.claude/settings.json` : `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectMcpConfigPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.mcp.json` : `${homedir()}/.mcp.json`,
    );
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === join(WINDOWS_HOME, '.claude', 'settings.json'),
    );

    await runInstallCli(['uninstall']);

    const written = findConfigWrite(mFs);
    expect(written).not.toBeNull();
    expect(written?.platformTarget).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Install side: verify platformTarget persisted after each install variant
  // ---------------------------------------------------------------------------

  it('install --windows-cc persists platformTarget wsl-windows-cc', async () => {
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['install', '--windows-cc']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-windows-cc');
  });

  it('install --linux-cc persists platformTarget wsl-linux-cc', async () => {
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['install', '--linux-cc']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-linux-cc');
  });

  describe('--tier-file', () => {
    const tier = {
      name: 'nr-it',
      destination: { type: 'nr', licenseKeyCommand: ['/usr/local/libexec/nr-preflight-key'] },
      eventTypes: ['*'],
    };

    function serveFiles(config: Record<string, unknown>, tierJson: string): void {
      mFs.readFileSync.mockImplementation((path: unknown) =>
        String(path).endsWith('tier.json') ? tierJson : JSON.stringify(config),
      );
    }

    it('adds the tier and keeps the existing key as a default tier', async () => {
      serveFiles({ licenseKey: 'own-key', accountId: '999', mode: 'cloud' }, JSON.stringify(tier));

      await runInstallCli(['install', '--tier-file', '/tmp/tier.json']);

      const written = findConfigWrite(mFs);
      expect((written?.tiers as Array<{ name: string }>).map((t) => t.name)).toEqual([
        'default',
        'nr-it',
      ]);
      expect(written?.licenseKey).toBe('own-key');
    });

    it('puts the tier first with --tier-position first', async () => {
      serveFiles({ licenseKey: 'own-key', mode: 'both' }, JSON.stringify(tier));

      await runInstallCli(['install', '--tier-file', '/tmp/tier.json', '--tier-position', 'first']);

      const names = (findConfigWrite(mFs)?.tiers as Array<{ name: string }>).map((t) => t.name);
      expect(names).toEqual(['nr-it', 'default']);
    });

    it.each([
      ['no config', {}],
      ['a local-mode config', { mode: 'local' }],
      ['a cloud config with no key', { mode: 'cloud' }],
    ])('refuses a tier that would become primary on %s', async (_label, config) => {
      serveFiles(config, JSON.stringify(tier));
      const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow(
        'would become the primary tier',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      stderrSpy.mockRestore();
      expect(stderr).toContain('receives the audit log');
      expect(stderr).toContain('--tier-position first');
      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('says the existing tiers have no nr tier when only a local tier sits beside a top-level key', async () => {
      serveFiles(
        {
          mode: 'both',
          licenseKey: 'own-key',
          tiers: [
            { name: 'dir', destination: { type: 'local', path: '/tmp/x' }, eventTypes: ['*'] },
          ],
        },
        JSON.stringify(tier),
      );
      const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow(
        'would become the primary tier',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      stderrSpy.mockRestore();
      expect(stderr).toContain('its tiers have no New Relic tier');
      expect(stderr).not.toContain('no New Relic account of its own');
      expect(stderr).not.toContain('--license-key');
      expect(stderr).toContain('--tier-position first');
      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('makes the tier primary on a config with no key when asked with --tier-position first', async () => {
      serveFiles({}, JSON.stringify(tier));

      await runInstallCli(['install', '--tier-file', '/tmp/tier.json', '--tier-position', 'first']);

      const written = findConfigWrite(mFs);
      expect((written?.tiers as Array<{ name: string }>).map((t) => t.name)).toEqual(['nr-it']);
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('"nr-it" is now the primary tier');
    });

    it('keeps a key given to the same run primary on a machine with no config', async () => {
      serveFiles({}, JSON.stringify(tier));
      mockedHelper.generateNrConfig.mockImplementation((licenseKey: unknown) => ({ licenseKey }));

      await runInstallCli(['install', '--tier-file', '/tmp/tier.json', '--license-key', 'own-key']);
      mockedHelper.generateNrConfig.mockImplementation(() => ({}));

      const written = findConfigWrite(mFs);
      expect((written?.tiers as Array<{ name: string }>).map((t) => t.name)).toEqual([
        'default',
        'nr-it',
      ]);
      expect(written?.licenseKey).toBe('own-key');
    });

    it('writes nothing for a tier key command that is not an absolute path', async () => {
      const relative = { ...tier, destination: { type: 'nr', licenseKeyCommand: ['op', 'read'] } };
      serveFiles({ licenseKey: 'own-key', mode: 'both' }, JSON.stringify(relative));

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow(
        'must be an absolute path',
      );

      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('writes nothing when the tier file is not valid JSON', async () => {
      serveFiles({}, '{not json');

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow(
        'process.exit(1)',
      );

      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('writes no hooks or config when the tier has no destination', async () => {
      serveFiles({}, JSON.stringify({ name: 'x', eventTypes: ['*'] }));

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow();

      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it.each([
      ['an nr tier with no key', { name: 't', destination: { type: 'nr' }, eventTypes: ['*'] }],
      [
        'an unknown event type',
        { name: 't', destination: { type: 'nr', licenseKey: 'k' }, eventTypes: ['NotAType'] },
      ],
      [
        'metrics on a local tier',
        {
          name: 't',
          destination: { type: 'local', path: '/tmp/x' },
          eventTypes: ['*'],
          metrics: true,
        },
      ],
      [
        'the name of the carried default tier',
        { name: 'default', destination: { type: 'nr', licenseKey: 'k' }, eventTypes: ['*'] },
      ],
    ])('writes no hooks or config for %s', async (_label, bad) => {
      serveFiles({ licenseKey: 'own-key', mode: 'cloud' }, JSON.stringify(bad));

      await expect(runInstallCli(['install', '--tier-file', '/tmp/tier.json'])).rejects.toThrow();

      expect(mFs.writeFileSync).not.toHaveBeenCalled();
    });

    it('rejects --tier-position without --tier-file', async () => {
      await expect(runInstallCli(['install', '--tier-position', 'last'])).rejects.toThrow(
        'process.exit(1)',
      );
    });
  });

  it('bare WSL install with savedPlatform wsl-linux-cc re-persists wsl-linux-cc', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-linux-cc' }));

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-linux-cc');
  });

  it('bare non-WSL install persists platformTarget native', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('native');
  });

  // Regression guard: a stale platformTarget='native' in config.json (written by a
  // prior non-WSL install) must not suppress the WSL-mode informational message or
  // bypass WSL detection. 'native' is not a valid WSL target and must be treated as
  // if no saved platform exists when isWsl() returns true.
  it('bare WSL install with stale savedPlatform native ignores saved value and defaults to wsl-linux-cc', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'native' }));

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-linux-cc');
  });

  // ---------------------------------------------------------------------------
  // Remaining uninstall cases
  // ---------------------------------------------------------------------------

  it('--linux-cc uninstall with savedPlatform wsl-linux-cc does not erase savedPlatform', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-linux-cc' }));

    await runInstallCli(['uninstall', '--linux-cc']);

    const configWrites = mFs.writeFileSync.mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith('config.json.tmp'),
    );
    const erasedPlatform = configWrites.some((c: unknown[]) => {
      const written = JSON.parse(String(c[1])) as Record<string, unknown>;
      return !('platformTarget' in written);
    });
    expect(erasedPlatform).toBe(false);
  });

  it('bare non-WSL uninstall clears platformTarget', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'native' }));
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === `${homedir()}/.claude/settings.json`,
    );

    await runInstallCli(['uninstall']);

    const written = findConfigWrite(mFs);
    expect(written).not.toBeNull();
    expect(written?.platformTarget).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // A Windows CC user who runs --linux-cc uninstall (to clean stale Linux paths)
  // must get Windows CC back on the next bare install — savedPlatform is preserved.
  // ---------------------------------------------------------------------------

  it('install --windows-cc → uninstall --linux-cc → bare install still uses Windows CC', async () => {
    mFs.readFileSync.mockReturnValue('{}');

    // Install Windows CC
    await runInstallCli(['install', '--windows-cc']);

    // Simulate the state written above (config.json now has wsl-windows-cc)
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));

    // Uninstall --linux-cc — must not clear savedPlatform
    await runInstallCli(['uninstall', '--linux-cc']);

    // Bare install — savedPlatform is still wsl-windows-cc; must use Windows CC paths
    const mergeCallsBefore = mockedHelper.mergeSettings.mock.calls.length;
    await runInstallCli(['install']);

    const lastCall = mockedHelper.mergeSettings.mock.calls[mergeCallsBefore];
    expect(lastCall?.[2]).toEqual({ platform: 'wsl-windows-cc' });
  });

  // ---------------------------------------------------------------------------
  // Untested resolvePlatform branch: saved wsl-windows-cc + interop disabled
  // ---------------------------------------------------------------------------

  // Realistic scenario: user installed with --windows-cc, later disables WSL
  // interop, then tries to reinstall. Must exit with a clear message rather
  // than silently using the wrong platform.
  it('bare WSL install with savedPlatform wsl-windows-cc but no windowsHome exits 1', async () => {
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));

    await expect(runInstallCli(['install'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Windows home could not be resolved');
  });

  // Standalone confirmation that the saved wsl-windows-cc path (with interop
  // available) uses Windows CC — the round-trip proves this indirectly, but a
  // direct test makes the coverage explicit.
  it('bare WSL install with savedPlatform wsl-windows-cc uses Windows CC paths', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));

    await runInstallCli(['install']);

    expect(mockedHelper.mergeSettings).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      platform: 'wsl-windows-cc',
    });
    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBe('wsl-windows-cc');
  });

  // ---------------------------------------------------------------------------
  // Untested handleUninstall branches
  // ---------------------------------------------------------------------------

  it('uninstall --windows-cc on WSL with no windowsHome exits 1', async () => {
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);

    await expect(runInstallCli(['uninstall', '--windows-cc'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Windows home directory could not be resolved');
  });

  it('bare uninstall with savedPlatform wsl-windows-cc but no windowsHome exits 1', async () => {
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));

    await expect(runInstallCli(['uninstall'])).rejects.toThrow('process.exit(1)');
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Windows home could not be resolved');
  });

  // Regression guard: non-WSL machine with stale wsl-windows-cc in config.json must not
  // exit 1 with a "re-enable WSL interop" message — that message is impossible to action.
  // The fix: when !wslEnv, treat Windows CC paths as unreachable and clean Linux paths only.
  it('bare uninstall with stale savedPlatform wsl-windows-cc on non-WSL machine cleans Linux paths and succeeds', async () => {
    mockedPlatform.isWsl.mockReturnValue(false);
    mockedPlatform.resolveWindowsHome.mockReturnValue(null);
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === join(homedir(), '.newrelic-preflight', 'config.json'),
    );

    // Must NOT exit 1 — user on a native machine with a stale cross-machine config.
    await runInstallCli(['uninstall']);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).not.toContain('WSL interop may be disabled');
    // Linux-side settings and MCP paths must be targeted (not Windows paths).
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), null);
    expect(mockedHelper.detectMcpConfigPath).toHaveBeenCalledWith(expect.anything(), null);
  });

  it('bare uninstall with savedPlatform wsl-linux-cc clears platformTarget and targets Windows paths', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-linux-cc' }));
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectSettingsPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.claude/settings.json` : `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectMcpConfigPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.mcp.json` : `${homedir()}/.mcp.json`,
    );

    await runInstallCli(['uninstall']);

    const written = findConfigWrite(mFs);
    expect(written).not.toBeNull();
    expect(written?.platformTarget).toBeUndefined();
    // wsl-linux-cc bare uninstall also cleans Windows-side hooks when interop is available
    // (a prior --windows-cc install may have left hooks there).
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), WINDOWS_HOME);
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), null);
  });

  // clearSavedPlatform must preserve unrelated config fields — if it
  // overwrote config.json with just '{}' the user's licenseKey/accountId
  // would be silently wiped on every uninstall.
  it('bare uninstall preserves non-platformTarget fields in config.json', async () => {
    mFs.readFileSync.mockReturnValue(
      JSON.stringify({
        platformTarget: 'wsl-linux-cc',
        licenseKey: 'NRLIC-test',
        accountId: '12345',
      }),
    );
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === `${homedir()}/.claude/settings.json`,
    );

    await runInstallCli(['uninstall']);

    const written = findConfigWrite(mFs);
    expect(written?.platformTarget).toBeUndefined();
    expect(written?.licenseKey).toBe('NRLIC-test');
    expect(written?.accountId).toBe('12345');
  });

  // Pre-1.0.4 install: no platformTarget in config — the else branch cleans
  // both paths as a safety net and clears whatever was there.
  it('bare uninstall with no savedPlatform (pre-1.0.4) clears config and cleans both paths', async () => {
    mFs.readFileSync.mockReturnValue('{}'); // no platformTarget
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === join(homedir(), '.newrelic-preflight', 'config.json') ||
        String(p) === join(WINDOWS_HOME, '.claude', 'settings.json'),
    );
    mockedHelper.detectSettingsPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.claude/settings.json` : `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectMcpConfigPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.mcp.json` : `${homedir()}/.mcp.json`,
    );

    await runInstallCli(['uninstall']);

    // clearSavedPlatform writes to config.json — even starting from '{}', it writes '{}'
    const written = findConfigWrite(mFs);
    expect(written).not.toBeNull();
    expect(written?.platformTarget).toBeUndefined();
    // Both Windows and Linux paths were targeted (includeWindows=true when windowsHome reachable)
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), WINDOWS_HOME);
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), null);
  });

  // A user who ran `preflight install --linux-cc` then `preflight install --windows-cc`
  // (without uninstalling first) has Linux-side hooks still on disk. A bare uninstall
  // must clean both Windows AND Linux paths so those stale hooks don't keep firing.
  it('bare uninstall with savedPlatform wsl-windows-cc also targets Linux-side paths', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ platformTarget: 'wsl-windows-cc' }));
    mockedHelper.detectSettingsPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.claude/settings.json` : `${homedir()}/.claude/settings.json`,
    );
    mockedHelper.detectMcpConfigPath.mockImplementation((_scope: unknown, wh: unknown) =>
      wh ? `${String(wh)}/.mcp.json` : `${homedir()}/.mcp.json`,
    );

    await runInstallCli(['uninstall']);

    // Both Windows-side and Linux-side paths must be targeted (symmetric with the
    // wsl-linux-cc case which also cleans the opposite platform's leftover hooks).
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), WINDOWS_HOME);
    expect(mockedHelper.detectSettingsPath).toHaveBeenCalledWith(expect.anything(), null);
  });

  // When the MCP config write fails after the settings write succeeded, the error
  // message must name the MCP config path so the user can diagnose which file failed.
  it('MCP config write failure names the MCP config path in the error output', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mFs.readFileSync.mockReturnValue('{}');
    const writeFsMock = fsMod as unknown as { writeFileSync: jest.Mock };
    // Call 1: settingsPath.tmp (success), Call 2: mcpPath.tmp (failure)
    writeFsMock.writeFileSync
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });

    await expect(runInstallCli(['install'])).rejects.toThrow();

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    const mcpPath = mockedHelper.detectMcpConfigPath.mock.results[0]?.value as string;
    expect(stderr).toContain(mcpPath);
    expect(stderr).toContain('EACCES');
    stderrSpy.mockRestore();
  });

  // When credentials are explicitly provided and the NR config write fails, the
  // error must be fatal — the process must not exit 0 while silently discarding
  // the user's credentials.
  it('NR config write failure with credentials re-throws (fatal, not silent exit 0)', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mFs.readFileSync.mockReturnValue('{}');
    const writeFsMock = fsMod as unknown as { writeFileSync: jest.Mock };
    // Calls 1+2: settings and mcp writes succeed; call 3: config.json.tmp write fails.
    writeFsMock.writeFileSync
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });

    await expect(
      runInstallCli(['install', '--license-key', 'NRLIC-test', '--account-id', '12345']),
    ).rejects.toThrow();

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Failed to save New Relic config');
    expect(stderr).toContain('EACCES');
    stderrSpy.mockRestore();
  });

  // Bare uninstall on a machine that never had preflight installed must not create
  // config.json from scratch (clearSavedPlatform must be a no-op when the file
  // does not exist).
  it('bare uninstall does not create config.json on a clean machine (no prior install)', async () => {
    // Default mock: existsSync returns false for everything — no files on disk.
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['uninstall']);

    const configWrites = (
      fsMod as unknown as { writeFileSync: jest.Mock }
    ).writeFileSync.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('config.json.tmp'));
    expect(configWrites).toHaveLength(0);
  });

  it('bare uninstall on a clean machine prints "Nothing installed" and returns early', async () => {
    // Default mock: existsSync returns false for everything — no files on disk.
    mFs.readFileSync.mockReturnValue('{}');
    // Explicitly reset schedule/daemon mocks — clearAllMocks() doesn't reset mockReturnValue,
    // so a leaked installed:true from a prior describe would make changeSummary non-empty.
    mockedSchedule.getScheduleStatus.mockReturnValue({ installed: false, readable: false });
    (
      scheduleMod as unknown as { getDashboardDaemonStatus: jest.Mock }
    ).getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });

    await runInstallCli(['uninstall']);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Nothing installed — no changes to make.');
  });

  // When the platformTarget write fails and no credentials were provided (the common
  // case), the user must see a warning rather than a silent no-op so they know the
  // next install will re-detect the platform from scratch.
  it('platformTarget write failure without credentials prints a warning to stderr', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mFs.readFileSync.mockReturnValue('{}');
    const writeFsMock = fsMod as unknown as { writeFileSync: jest.Mock };
    // Calls 1+2 succeed (settings and mcp), call 3 fails (config.json.tmp for platformTarget)
    writeFsMock.writeFileSync
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('EPERM: read-only file system');
      });

    await runInstallCli(['install']); // non-fatal — must not throw

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Could not persist platform target');
    expect(stderr).toContain('re-detect');
    stderrSpy.mockRestore();
  });

  // Non-WSL machine: bare install (no credentials) + unreadable config.json: warn,
  // skip config write, but complete — hooks still installed. The EACCES fires at the
  // credentials read (second read), not in resolvePlatform, and is non-fatal when no
  // credentials are being written. On WSL, EACCES on config.json is always fatal because
  // it could mask a saved wsl-windows-cc platform (see 'WSL EACCES is fatal' test).
  it('bare install with unreadable config.json warns and skips config write (non-fatal)', async () => {
    mockedPlatform.isWsl.mockReturnValue(false); // non-WSL: EACCES fires at credentials read
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return '{}';
    });
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);

    await runInstallCli(['install']); // must not throw

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Could not read existing NR config');
    expect(stderr).toContain('EACCES');
    // No config.json write — credentials are safe.
    const configWrites = mFs.writeFileSync.mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith('config.json.tmp'),
    );
    expect(configWrites).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  // WSL + unreadable config.json is always fatal: a saved wsl-windows-cc platform
  // could be hiding behind the EACCES, and silently falling back to wsl-linux-cc would
  // silently destroy the user's Windows CC setup.
  it('WSL bare install with unreadable config.json is fatal (prevents silent wsl-windows-cc override)', async () => {
    // isWsl=true is the beforeEach default
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return '{}';
    });
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);

    await expect(runInstallCli(['install'])).rejects.toThrow();

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Fix file permissions');
    // Hooks must NOT be written — install aborted before hook write.
    const hookWrites = mFs.writeFileSync.mock.calls.filter(
      (c: unknown[]) =>
        String(c[0]).endsWith('settings.json.tmp') || String(c[0]).endsWith('.mcp.json.tmp'),
    );
    expect(hookWrites).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  // Regression guard: WSL + explicit platform flag + EACCES must NOT be fatal when no
  // credentials are provided. The explicit flag makes savedPlatform irrelevant, so EACCES
  // only means we can't persist platformTarget — same as the non-fatal non-WSL path.
  it('WSL install with --windows-cc and unreadable config.json is non-fatal (explicit flag makes savedPlatform irrelevant)', async () => {
    // isWsl=true is the beforeEach default
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return '{}';
    });
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);

    // Must not throw — explicit flag makes the saved platform irrelevant.
    await runInstallCli(['install', '--windows-cc']);

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Could not read existing NR config');
    // No config.json write — platformTarget not persisted, but hooks were installed.
    const configWrites = mFs.writeFileSync.mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith('config.json.tmp'),
    );
    expect(configWrites).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  // Credentialed install + unreadable config.json is fatal: we cannot safely persist
  // credentials without knowing the existing file contents.
  it('credentialed install with unreadable config.json is fatal (prevents silent credential wipe)', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return '{}';
    });
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);

    await expect(
      runInstallCli(['install', '--license-key', 'NRLIC-foo', '--account-id', '12345']),
    ).rejects.toThrow();

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Cannot read existing NR config');
    expect(stderr).toContain('EACCES');
    stderrSpy.mockRestore();
  });

  // Regression test: clearSavedPlatform previously used a lenient JSON reader that
  // silently returned {} on EACCES/EPERM, causing writeJsonFile to overwrite
  // config.json with {} and wipe licenseKey/accountId. Fix: use readJsonFileStrict —
  // IO errors are non-fatal (caught by the outer try/catch) and produce no write
  // rather than a credential-destroying write.
  it('uninstall with unreadable config.json does not write {} (no credential wipe)', async () => {
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return '{}';
    });

    await runInstallCli(['uninstall']); // non-fatal — must not throw

    // clearSavedPlatform must not write anything when the read fails.
    const configWrites = mFs.writeFileSync.mock.calls.filter((c: unknown[]) =>
      String(c[0]).endsWith('config.json.tmp'),
    );
    expect(configWrites).toHaveLength(0);
  });

  it('install takes the license key and account id from the environment', async () => {
    const saved = {
      key: process.env.NEW_RELIC_LICENSE_KEY,
      account: process.env.NEW_RELIC_ACCOUNT_ID,
    };
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-from-env';
    process.env.NEW_RELIC_ACCOUNT_ID = '4242';
    mFs.readFileSync.mockReturnValue('{}');
    try {
      await runInstallCli(['install']);
    } finally {
      if (saved.key === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = saved.key;
      if (saved.account === undefined) delete process.env.NEW_RELIC_ACCOUNT_ID;
      else process.env.NEW_RELIC_ACCOUNT_ID = saved.account;
    }

    expect(mockedHelper.generateNrConfig).toHaveBeenCalledWith('NRLIC-from-env', '4242');
  });

  async function installWithAmbientEnv(storedConfig: string): Promise<string> {
    const saved = {
      key: process.env.NEW_RELIC_LICENSE_KEY,
      account: process.env.NEW_RELIC_ACCOUNT_ID,
    };
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-ambient';
    process.env.NEW_RELIC_ACCOUNT_ID = '222';
    mFs.readFileSync.mockReturnValue(storedConfig);
    try {
      await runInstallCli(['install']);
    } finally {
      if (saved.key === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = saved.key;
      if (saved.account === undefined) delete process.env.NEW_RELIC_ACCOUNT_ID;
      else process.env.NEW_RELIC_ACCOUNT_ID = saved.account;
    }
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  it('install does not let ambient env overwrite a stored license key', async () => {
    const stdout = await installWithAmbientEnv('{"licenseKey":"KEY-A","accountId":"111"}');
    expect(mockedHelper.generateNrConfig).not.toHaveBeenCalled();
    expect(stdout).not.toContain('New Relic config written');
  });

  it('install as a target-user child applies the key it was handed over a stored one', async () => {
    process.env.PREFLIGHT_INSTALL_CREDENTIALS_EXPLICIT = '1';
    try {
      await installWithAmbientEnv('{"licenseKey":"KEY-A","accountId":"111"}');
    } finally {
      delete process.env.PREFLIGHT_INSTALL_CREDENTIALS_EXPLICIT;
    }
    expect(mockedHelper.generateNrConfig).toHaveBeenCalledWith('NRLIC-ambient', '222');
  });

  it('install does not add a plaintext key next to a stored licenseKeyCommand', async () => {
    await installWithAmbientEnv('{"licenseKeyCommand":{"command":"/usr/bin/security","args":[]}}');
    expect(mockedHelper.generateNrConfig).not.toHaveBeenCalled();
  });

  it('install does not let ambient env overwrite a key stored in the pre-rename directory', async () => {
    const legacyConfig = join(homedir(), '.nr-ai-observe', 'config.json');
    const saved = {
      key: process.env.NEW_RELIC_LICENSE_KEY,
      account: process.env.NEW_RELIC_ACCOUNT_ID,
    };
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-ambient';
    process.env.NEW_RELIC_ACCOUNT_ID = '222';
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === legacyConfig) return '{"licenseKey":"KEY-A","accountId":"111"}';
      return '{}';
    });
    try {
      await runInstallCli(['install']);
    } finally {
      if (saved.key === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = saved.key;
      if (saved.account === undefined) delete process.env.NEW_RELIC_ACCOUNT_ID;
      else process.env.NEW_RELIC_ACCOUNT_ID = saved.account;
    }
    expect(mockedHelper.generateNrConfig).not.toHaveBeenCalled();
  });

  it('install says where an env-sourced key came from', async () => {
    const stdout = await installWithAmbientEnv('{}');
    expect(stdout).toContain('License key read from NEW_RELIC_LICENSE_KEY');
  });

  it('install with only an ambient env key does not print the missing-credentials hint', async () => {
    const saved = process.env.NEW_RELIC_LICENSE_KEY;
    const savedAccount = process.env.NEW_RELIC_ACCOUNT_ID;
    process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-ambient';
    delete process.env.NEW_RELIC_ACCOUNT_ID;
    mFs.readFileSync.mockReturnValue('{}');
    try {
      await runInstallCli(['install']);
    } finally {
      if (saved === undefined) delete process.env.NEW_RELIC_LICENSE_KEY;
      else process.env.NEW_RELIC_LICENSE_KEY = saved;
      if (savedAccount !== undefined) process.env.NEW_RELIC_ACCOUNT_ID = savedAccount;
    }
    const stdout = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stdout).not.toContain('is required to save NR config');
  });

  describe('--target-user', () => {
    const dev = { name: 'dev', uid: 501, gid: 20, home: '/Users/dev' };
    let uidSpy: ReturnType<typeof jest.spyOn>;
    let stderrSpy: ReturnType<typeof jest.spyOn>;
    let exitSpy: ReturnType<typeof jest.spyOn>;

    function asUid(uid: number): void {
      uidSpy = jest.spyOn(process, 'getuid').mockReturnValue(uid);
    }

    beforeEach(() => {
      mFs.readFileSync.mockReturnValue('{}');
      mockedTargetUser.lookupUser.mockReset().mockReturnValue(dev);
      mockedTargetUser.runInstallAsUser.mockReset().mockReturnValue(0);
      stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit');
      }) as never);
    });

    afterEach(() => {
      uidSpy?.mockRestore();
      stderrSpy.mockRestore();
      exitSpy.mockRestore();
      process.exitCode = undefined;
    });

    it('as root re-runs the install as the user and writes nothing itself', async () => {
      asUid(0);

      await runInstallCli([
        'install',
        '--target-user',
        'dev',
        '--license-key',
        'NRLIC-k',
        '--account-id',
        '9',
      ]);

      expect(mockedTargetUser.lookupUser).toHaveBeenCalledWith('dev');
      expect(mockedTargetUser.runInstallAsUser).toHaveBeenCalledWith(
        dev,
        process.argv.slice(1),
        expect.objectContaining({ licenseKey: 'NRLIC-k', accountId: '9' }),
      );
      expect(mockedHelper.mergeSettings).not.toHaveBeenCalled();
    });

    it('marks the credentials explicit only when the caller passed them', async () => {
      asUid(0);
      await runInstallCli(['install', '--target-user', 'dev', '--license-key', 'NRLIC-k']);
      await runInstallCli(['install', '--target-user', 'dev']);

      const calls = mockedTargetUser.runInstallAsUser.mock.calls;
      expect(calls[0]?.[2]).toMatchObject({ explicit: true });
      expect(calls[1]?.[2]).toMatchObject({ explicit: false });
    });

    it('does not mark an account ID alone as an explicit key replacement', async () => {
      asUid(0);
      await runInstallCli(['install', '--target-user', 'dev', '--account-id', '123']);

      const credentials = mockedTargetUser.runInstallAsUser.mock.calls[0]?.[2];
      expect(credentials).toMatchObject({ accountId: '123', explicit: false });
    });

    it('rejects --kiro', async () => {
      asUid(0);

      await expect(runInstallCli(['install', '--target-user', 'dev', '--kiro'])).rejects.toThrow(
        'process.exit',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderr).toContain('--kiro cannot be combined with --target-user');
      expect(mockedTargetUser.runInstallAsUser).not.toHaveBeenCalled();
    });

    it('hands the resolved key to the child so it never goes through argv', async () => {
      asUid(0);
      process.env.NEW_RELIC_LICENSE_KEY = 'NRLIC-env';
      try {
        await runInstallCli(['install', '--target-user', 'dev']);
      } finally {
        delete process.env.NEW_RELIC_LICENSE_KEY;
      }

      expect(mockedTargetUser.runInstallAsUser).toHaveBeenCalledWith(
        dev,
        process.argv.slice(1),
        expect.objectContaining({ licenseKey: 'NRLIC-env' }),
      );
    });

    it('passes the child exit status through', async () => {
      asUid(0);
      mockedTargetUser.runInstallAsUser.mockReturnValue(3);

      await runInstallCli(['install', '--target-user', 'dev']);

      expect(process.exitCode).toBe(3);
    });

    it('reports a spawn failure and exits 1', async () => {
      asUid(0);
      mockedTargetUser.runInstallAsUser.mockImplementation(() => {
        throw new Error('spawn /nonexistent/node ENOENT');
      });

      await expect(runInstallCli(['install', '--target-user', 'dev'])).rejects.toThrow(
        'process.exit',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderr).toContain('Could not run the install as dev: spawn /nonexistent/node ENOENT');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('refuses when not root', async () => {
      asUid(777);

      await expect(runInstallCli(['install', '--target-user', 'dev'])).rejects.toThrow(
        'process.exit',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderr).toContain('--target-user dev requires running as root');
      expect(mockedTargetUser.runInstallAsUser).not.toHaveBeenCalled();
    });

    it('installs in place when the target is the current user', async () => {
      asUid(501);

      await runInstallCli(['install', '--target-user', 'dev']);

      expect(mockedTargetUser.runInstallAsUser).not.toHaveBeenCalled();
      expect(mockedHelper.mergeSettings).toHaveBeenCalled();
    });

    it('exits 1 on an unknown user', async () => {
      asUid(0);
      mockedTargetUser.lookupUser.mockImplementation(() => {
        throw new Error('User not found: ghost');
      });

      await expect(runInstallCli(['install', '--target-user', 'ghost'])).rejects.toThrow(
        'process.exit',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderr).toContain('User not found: ghost');
    });

    it('rejects --project', async () => {
      asUid(0);

      await expect(runInstallCli(['install', '--target-user', 'dev', '--project'])).rejects.toThrow(
        'process.exit',
      );

      const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stderr).toContain('--project cannot be combined with --target-user');
      expect(mockedTargetUser.lookupUser).not.toHaveBeenCalled();
      expect(mockedTargetUser.runInstallAsUser).not.toHaveBeenCalled();
    });

    it('warns which home a root install without a target will configure', async () => {
      asUid(0);

      await runInstallCli(['install']);

      const stdout = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(stdout).toContain('Running as root');
      expect(stdout).toContain('--target-user <name>');
      expect(mockedHelper.mergeSettings).toHaveBeenCalled();
    });
  });

  // Bug fix: !nrConfigWriteFailed guard was suppressing the missing-license-key hint when
  // a partial credential was passed AND the platformTarget write failed. Both messages
  // carry independent information and must both fire.
  it('account ID without a license key + platformTarget write failure: license-key hint still prints', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mFs.readFileSync.mockReturnValue('{}');
    const writeFsMock = fsMod as unknown as { writeFileSync: jest.Mock };
    // Settings and MCP writes succeed; config.json.tmp write fails.
    writeFsMock.writeFileSync
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('EPERM: read-only file system');
      });

    await runInstallCli(['install', '--account-id', '111']); // non-fatal

    const stdout = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stdout).toContain('is required to save NR config');
    stderrSpy.mockRestore();
  });

  // Malformed config.json is always fatal: readJsonFileStrict throws SyntaxError at the
  // single config read at the top of handleInstall. The install cannot safely write back
  // to corrupt JSON and must abort — re-detection would overwrite unknown existing state.
  it('install with malformed config.json is fatal (SyntaxError cannot be auto-detected around)', async () => {
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const configPath = join(homedir(), '.newrelic-preflight', 'config.json');
    mFs.readFileSync.mockImplementation((p: unknown) => {
      if (String(p) === configPath) return '{"licenseKey": "NRLIC-truncated';
      return '{}';
    });
    mFs.existsSync.mockImplementation((p: unknown) => String(p) === configPath);

    await expect(runInstallCli(['install'])).rejects.toThrow();

    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(stderr).toContain('Cannot read existing NR config');
    expect(stderr).toContain('invalid JSON');
    stderrSpy.mockRestore();
  });

  // The --mode option's help text claims "default: local", but nothing
  // enforced that — omitting --mode meant no mode was written, and
  // loadMcpConfig's own fallback resolves that to 'cloud'. Defaulting to
  // 'local' only when no mode is already saved makes the help text true
  // without disturbing existing users.
  it('bare install with no existing config and no --mode defaults mode to local', async () => {
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.mode).toBe('local');
  });

  it('install without --mode preserves an existing saved mode (no silent overwrite)', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ mode: 'cloud' }));

    await runInstallCli(['install', '--windows-cc']);

    const written = findConfigWrite(mFs);
    expect(written?.mode).toBe('cloud');
  });

  it('install --mode local overrides an existing saved cloud mode', async () => {
    mFs.readFileSync.mockReturnValue(JSON.stringify({ mode: 'cloud' }));

    await runInstallCli(['install', '--mode', 'local']);

    const written = findConfigWrite(mFs);
    expect(written?.mode).toBe('local');
  });

  it('install --mode both persists mode both on a fresh config', async () => {
    mFs.readFileSync.mockReturnValue('{}');

    await runInstallCli(['install', '--mode', 'both']);

    const written = findConfigWrite(mFs);
    expect(written?.mode).toBe('both');
  });

  it('install without --mode on an existing credentialed config with no mode key does not write one (protects pre-existing cloud users)', async () => {
    mFs.readFileSync.mockReturnValue(
      JSON.stringify({ licenseKey: 'NRLIC-existing', accountId: '12345' }),
    );

    await runInstallCli(['install']);

    const written = findConfigWrite(mFs);
    expect(written?.mode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// preflight update
// ---------------------------------------------------------------------------

describe('preflight update', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let fetchSpy: ReturnType<typeof jest.spyOn>;
  let mFs: { existsSync: jest.Mock; realpathSync: jest.Mock; readFileSync: jest.Mock };
  let mExec: { execFileSync: jest.Mock };

  beforeEach(async () => {
    jest.clearAllMocks();
    mFs = fsMod as unknown as {
      existsSync: jest.Mock;
      realpathSync: jest.Mock;
      readFileSync: jest.Mock;
    };
    mExec = childMod as unknown as { execFileSync: jest.Mock };
    // Reset implementations (clearAllMocks only clears call records, not implementations).
    mExec.execFileSync.mockReset();
    mFs.readFileSync.mockReturnValue('{}');
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
    mFs.existsSync.mockImplementation(() => false);
    // Reset implementations set per-test (clearAllMocks only clears call records).
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'y'),
      close: jest.fn(),
    });
    const childModForSpawn = await import('node:child_process');
    (childModForSpawn.spawn as unknown as jest.Mock).mockImplementation(() => ({
      unref: jest.fn(),
    }));
    // Default: config can't be loaded, so verification is skipped silently and
    // the pre-existing unconditional-success messages are preserved. Tests that
    // want to exercise real verification override this explicitly.
    mockedConfig.loadMcpConfig.mockImplementation(() => {
      throw new Error('no config file');
    });
    fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('fetch not mocked'));
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    fetchSpy.mockRestore();
    process.exitCode = undefined;
    jest.useRealTimers();
  });

  function getOutput(): string {
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  it('exits 1 with package-manager hint when not a git repository (npm global install)', async () => {
    mFs.realpathSync.mockReturnValue(
      '/usr/local/lib/node_modules/@newrelic/preflight/dist/index.js',
    );
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/usr/local/lib/node_modules/@newrelic/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation((cmd: unknown) => {
      if (cmd === 'git') throw new Error('not a git repository');
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('package manager');
    expect(output).toContain('npm install -g @newrelic/preflight@latest');
  });

  it('exits 1 with package-manager hint when installed into node_modules (local npm install)', async () => {
    mFs.realpathSync.mockReturnValue(
      '/home/user/myproject/node_modules/@newrelic/preflight/dist/index.js',
    );
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) === '/home/user/myproject/node_modules/@newrelic/preflight/package.json',
    );
    // git root is the project root; repoRoot sits below node_modules in the tree
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === 'git' && (args as string[]).includes('--show-toplevel'))
        return '/home/user/myproject';
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('package manager');
    expect(output).toContain('npm install -g @newrelic/preflight@latest');
  });

  it('exits 1 with the brew upgrade hint on a Homebrew install, without running git', async () => {
    mFs.realpathSync.mockReturnValue(
      '/opt/homebrew/Cellar/preflight/1.57.4/libexec/lib/node_modules/@newrelic/preflight/dist/index.js',
    );
    mFs.existsSync.mockImplementation(
      (p: unknown) =>
        String(p) ===
        '/opt/homebrew/Cellar/preflight/1.57.4/libexec/lib/node_modules/@newrelic/preflight/package.json',
    );
    // On Apple Silicon the Cellar is inside Homebrew's own git repo.
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === 'git' && (args as string[]).includes('--show-toplevel')) return '/opt/homebrew';
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('installed with Homebrew');
    expect(output).toContain('brew upgrade preflight');
    expect(output).not.toContain('npm install -g');
    expect(mExec.execFileSync).not.toHaveBeenCalled();
  });

  it('exits 1 with git-not-installed hint when git binary is absent', async () => {
    mFs.realpathSync.mockReturnValue('/home/user/projects/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/projects/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation(() => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('git is not installed');
    expect(output).toContain('https://git-scm.com');
    expect(output).not.toContain('package manager');
  });

  it('proceeds with update when source clone is inside a path with a node_modules ancestor', async () => {
    mFs.realpathSync.mockReturnValue('/home/user/node_modules/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/node_modules/preflight/package.json',
    );
    // git root IS repoRoot — no node_modules in the relative path, so it is a source clone
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === 'git' && (args as string[]).includes('--show-toplevel'))
        return '/home/user/node_modules/preflight';
      return undefined;
    });
    await runInstallCli(['update']);
    const output = getOutput();
    expect(output).toContain('Update complete');
    expect(output).not.toContain('package manager');
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      'git',
      ['pull'],
      expect.objectContaining({ cwd: '/home/user/node_modules/preflight' }),
    );
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      'npm',
      ['run', 'build'],
      expect.objectContaining({ cwd: '/home/user/node_modules/preflight' }),
    );
  });

  it('exits 1 with diverged-branch hint when git pull fails', async () => {
    mFs.realpathSync.mockReturnValue('/home/user/projects/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/projects/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      const a = args as string[];
      if (cmd === 'git' && a.includes('--show-toplevel')) return '/home/user/projects/preflight';
      if (cmd === 'git' && a[0] === 'pull') throw new Error('fatal: divergent branches');
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('git pull failed');
    expect(output).toContain('diverged');
    expect(output).toContain('fetch origin');
    expect(output).toContain('reset --hard');
  });

  it('exits 1 with plain build error and no divergence hint when npm build fails', async () => {
    mFs.realpathSync.mockReturnValue('/home/user/projects/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/projects/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      const a = args as string[];
      if (cmd === 'git' && a.includes('--show-toplevel')) return '/home/user/projects/preflight';
      if (cmd === 'npm') throw new Error('Build failed');
    });
    await expect(runInstallCli(['update'])).rejects.toThrow('process.exit(1)');
    const output = getOutput();
    expect(output).toContain('Build failed');
    expect(output).not.toContain('diverged');
    expect(output).not.toContain('fetch origin');
    expect(
      (mExec.execFileSync.mock.calls as unknown[][]).filter(
        (c) => c[0] === 'git' && (c[1] as string[])[0] === 'pull',
      ),
    ).toHaveLength(1);
  });

  it('proceeds with update when package is a subdirectory of the git root (monorepo layout)', async () => {
    mFs.realpathSync.mockReturnValue('/repo/packages/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/repo/packages/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === 'git' && (args as string[]).includes('--show-toplevel')) return '/repo';
      return undefined;
    });
    await runInstallCli(['update']);
    const output = getOutput();
    expect(output).toContain('Update complete');
    expect(output).not.toContain('package manager');
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      'git',
      ['pull'],
      expect.objectContaining({ cwd: '/repo/packages/preflight' }),
    );
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      'npm',
      ['run', 'build'],
      expect.objectContaining({ cwd: '/repo/packages/preflight' }),
    );
  });

  function mockSuccessfulBuild(): void {
    mFs.realpathSync.mockReturnValue('/home/user/projects/preflight/dist/index.js');
    mFs.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/home/user/projects/preflight/package.json',
    );
    mExec.execFileSync.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === 'git' && (args as string[]).includes('--show-toplevel'))
        return '/home/user/projects/preflight';
      return undefined;
    });
  }

  it('auto-restarts the dashboard daemon with no prompt when installed, verifying it comes back healthy', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({
      installed: true,
      readable: true,
      binaryPath: '/usr/local/bin/preflight',
    });
    mFs.readFileSync.mockReturnValue('{"version":"1.4.0"}');
    mockedConfig.loadMcpConfig.mockReturnValue({
      dashboard: { host: '127.0.0.1', port: 7777 },
    });
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, version: '1.4.0' }),
    } as unknown as Response);
    await runInstallCli(['update']);
    expect(mockedSchedule.installDashboardDaemon).toHaveBeenCalledWith('/usr/local/bin/preflight');
    const output = getOutput();
    expect(output).toContain('Restarted the dashboard daemon');
    expect(output).not.toContain('could not be verified');
  });

  it('reports unhealthy when the daemon restarts but responds with a stale/mismatched version', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({
      installed: true,
      readable: true,
      binaryPath: '/usr/local/bin/preflight',
    });
    mFs.readFileSync.mockReturnValue('{"version":"1.4.0"}');
    mockedConfig.loadMcpConfig.mockReturnValue({
      dashboard: { host: '127.0.0.1', port: 7777 },
    });
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, version: '0.9.0' }),
    } as unknown as Response);

    jest.useFakeTimers();
    const updatePromise = runInstallCli(['update']);
    await jest.advanceTimersByTimeAsync(6_000);
    await updatePromise;
    jest.useRealTimers();

    const output = getOutput();
    expect(output).toContain('could not be verified as healthy');
    expect(output).not.toContain('✓ Restarted the dashboard daemon');
  });

  it('skips verification silently and keeps the success message when config cannot be loaded', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({
      installed: true,
      readable: true,
      binaryPath: '/usr/local/bin/preflight',
    });
    // loadMcpConfig throws by default in this suite's beforeEach — no override needed.
    await runInstallCli(['update']);
    const output = getOutput();
    expect(output).toContain('Restarted the dashboard daemon');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('warns without restarting when the daemon plist exists but is unreadable', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: true, readable: false });
    await runInstallCli(['update']);
    expect(mockedSchedule.installDashboardDaemon).not.toHaveBeenCalled();
    const output = getOutput();
    expect(output).toContain('unreadable');
  });

  it('does nothing further when no daemon and no live ad-hoc process are found', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    await runInstallCli(['update']);
    const output = getOutput();
    expect(output).not.toContain('Restart the running dashboard');
  });

  it('prompts default-yes and kills+respawns the ad-hoc process on accept', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({
        pid: 4242,
        argv: ['/repo/dist/index.js', '--local'],
        cwd: '/repo',
      })),
    }));
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    const childMod2 = await import('node:child_process');
    const spawnMock = childMod2.spawn as unknown as jest.Mock;
    await runInstallCli(['update']);
    expect(killSpy).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      ['/repo/dist/index.js', '--local'],
      expect.objectContaining({ cwd: '/repo', detached: true }),
    );
    const output = getOutput();
    expect(output).toContain('Dashboard restarted');
    killSpy.mockRestore();
  });

  it('does not kill the ad-hoc process when the user declines the prompt', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({
        pid: 4242,
        argv: ['/repo/dist/index.js', '--local'],
        cwd: '/repo',
      })),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'n'),
      close: jest.fn(),
    });
    const killSpy = jest.spyOn(process, 'kill');
    await runInstallCli(['update']);
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('does not report "Build failed" or exit(1) when the restart-offer prompt rejects', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({
        pid: 4242,
        argv: ['/repo/dist/index.js', '--local'],
        cwd: '/repo',
      })),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => {
        throw new Error('stdin stream error');
      }),
      close: jest.fn(),
    });
    // Build succeeded and completed normally; only the restart-offer prompt failed.
    await runInstallCli(['update']);
    const output = getOutput();
    expect(output).toContain('Update complete');
    expect(output).not.toContain('Build failed');
    expect(output).toContain('Restart offer failed unexpectedly');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('falls through to the ad-hoc check when the daemon restart cannot be verified as healthy', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({
      installed: true,
      readable: true,
      binaryPath: '/usr/local/bin/preflight',
    });
    mockedConfig.loadMcpConfig.mockReturnValue({
      dashboard: { host: '127.0.0.1', port: 7777 },
    });
    fetchSpy.mockRejectedValue(new Error('connection refused'));
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({
        pid: 4242,
        argv: ['/repo/dist/index.js', '--local'],
        cwd: '/repo',
      })),
    }));
    const childMod2 = await import('node:child_process');
    const spawnMock = childMod2.spawn as unknown as jest.Mock;
    const readlineMod = await import('node:readline/promises');
    const questionMock = jest.fn(async (_prompt: string) => 'y');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: questionMock,
      close: jest.fn(),
    });

    jest.useFakeTimers();
    const updatePromise = runInstallCli(['update']);
    // Two verification passes (daemon, then ad-hoc), 5s timeout each — advance
    // past both in one jump.
    await jest.advanceTimersByTimeAsync(11_000);
    await updatePromise;
    jest.useRealTimers();

    const output = getOutput();
    expect(output).toContain('could not be verified as healthy');
    expect(output).toContain('Checking for another running dashboard process instead');
    // The ad-hoc prompt text is passed to the (mocked) readline `question()`
    // call rather than written to stdout directly, so assert on the call
    // args to confirm the fallthrough actually reached the ad-hoc path.
    expect(questionMock).toHaveBeenCalledWith(
      expect.stringContaining('Restart the running dashboard (PID 4242)'),
    );
    expect(spawnMock).toHaveBeenCalled();
    expect(output).not.toContain('✓ Restarted the dashboard daemon');
  });

  it('prints a warning instead of a false success when the ad-hoc respawn cannot be verified as healthy', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({ installed: false, readable: false });
    mockedConfig.loadMcpConfig.mockReturnValue({
      dashboard: { host: '127.0.0.1', port: 7777 },
    });
    fetchSpy.mockRejectedValue(new Error('connection refused'));
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({
        pid: 4242,
        argv: ['/repo/dist/index.js', '--local'],
        cwd: '/repo',
      })),
    }));
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });

    jest.useFakeTimers();
    const updatePromise = runInstallCli(['update']);
    await jest.advanceTimersByTimeAsync(6_000);
    await updatePromise;
    jest.useRealTimers();

    const output = getOutput();
    expect(output).toContain('could not be verified as healthy');
    expect(output).not.toContain('✓ Dashboard restarted.');
    killSpy.mockRestore();
  });

  it('prints both warnings and does not crash when the daemon is unverified and no ad-hoc process exists', async () => {
    mockSuccessfulBuild();
    mockedSchedule.getDashboardDaemonStatus.mockReturnValue({
      installed: true,
      readable: true,
      binaryPath: '/usr/local/bin/preflight',
    });
    mockedConfig.loadMcpConfig.mockReturnValue({
      dashboard: { host: '127.0.0.1', port: 7777 },
    });
    fetchSpy.mockRejectedValue(new Error('connection refused'));
    // LocalStore default (from beforeEach) already returns null — no live ad-hoc process.

    jest.useFakeTimers();
    const updatePromise = runInstallCli(['update']);
    await jest.advanceTimersByTimeAsync(6_000);
    await updatePromise;
    jest.useRealTimers();

    const output = getOutput();
    expect(output).toContain('could not be verified as healthy');
    expect(output).toContain('Checking for another running dashboard process instead');
    expect(output).not.toContain('Restart the running dashboard');
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// preflight local
// ---------------------------------------------------------------------------

describe('preflight local', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(async () => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'y'),
      close: jest.fn(),
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  function getOutput(): string {
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  it('prints "No --local or --stdio processes running" when the registry is empty', async () => {
    await runInstallCli(['local']);
    expect(getOutput()).toContain('No --local or --stdio processes running');
  });

  it('cleans up dead entries silently before listing', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 2),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    await runInstallCli(['local']);
    expect(getOutput()).toContain('Cleaned up 2 stale registry entries');
  });

  it('lists live instances and marks the dashboard owner', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({ pid: 100, argv: [], cwd: '/owner' })),
      listLocalInstances: jest.fn(() => [
        { pid: 100, argv: [], cwd: '/owner', startedAt: Date.now() - 1000, alive: true },
        { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now() - 2000, alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    await runInstallCli(['local']);
    const output = getOutput();
    expect(output).toContain('2 --local process(es) running');
    expect(output).toContain('PID 100');
    expect(output).toContain('dashboard owner');
    expect(output).toContain('PID 200');
    expect(output).toContain('idle');
  });

  it('does not prompt or kill when --clean is omitted, even with orphans present', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => [
        { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const killSpy = jest.spyOn(process, 'kill');
    await runInstallCli(['local']);
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('--clean prompts default-yes and kills+unregisters every orphan on accept', async () => {
    const unregisterLocalInstance = jest.fn();
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({ pid: 100, argv: [], cwd: '/owner' })),
      listLocalInstances: jest.fn(() => [
        { pid: 100, argv: [], cwd: '/owner', startedAt: Date.now(), alive: true },
        { pid: 200, argv: [], cwd: '/orphan-a', startedAt: Date.now(), alive: true },
        { pid: 201, argv: [], cwd: '/orphan-b', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance,
      removeStdioHeartbeat: jest.fn(),
    }));
    const readlineMod = await import('node:readline/promises');
    const questionMock = jest.fn(async (_prompt: string) => 'y');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: questionMock,
      close: jest.fn(),
    });
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    await runInstallCli(['local', '--clean']);
    expect(killSpy).toHaveBeenCalledWith(200, 'SIGTERM');
    expect(killSpy).toHaveBeenCalledWith(201, 'SIGTERM');
    expect(unregisterLocalInstance).toHaveBeenCalledWith(200);
    expect(unregisterLocalInstance).toHaveBeenCalledWith(201);
    // The confirmation prompt text is passed as the argument to the (mocked)
    // readline `question()` call rather than written to stdout directly —
    // real readline writes it to the output stream itself, which this bare
    // mock doesn't replicate. Same pattern used by the `preflight update`
    // ad-hoc-restart prompt tests above.
    expect(questionMock).toHaveBeenCalledWith(
      expect.stringContaining('Kill 2 orphaned processes?'),
    );
    const output = getOutput();
    expect(output).toContain('Killed PID 200');
    expect(output).toContain('Killed PID 201');
    killSpy.mockRestore();
  });

  it('escalates to SIGKILL when the orphaned process does not exit within the grace period', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => [
        { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'y'),
      close: jest.fn(),
    });
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);

    jest.useFakeTimers();
    const runPromise = runInstallCli(['local', '--clean']);
    await jest.advanceTimersByTimeAsync(2100); // past the 2s grace-period loop
    await runPromise;
    jest.useRealTimers();

    expect(killSpy).toHaveBeenCalledWith(200, 'SIGTERM');
    expect(killSpy).toHaveBeenCalledWith(200, 'SIGKILL');
    killSpy.mockRestore();
  });

  it('does not escalate to SIGKILL when the process exits before the grace period ends', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => [
        { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'y'),
      close: jest.fn(),
    });
    let probeCount = 0;
    const killSpy = jest.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) {
        probeCount++;
        if (probeCount >= 2) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); // dead from the 2nd probe on
        }
        return true; // alive on the first probe
      }
      return true; // SIGTERM succeeds
    });

    jest.useFakeTimers();
    const runPromise = runInstallCli(['local', '--clean']);
    await jest.advanceTimersByTimeAsync(2100);
    await runPromise;
    jest.useRealTimers();

    expect(killSpy).toHaveBeenCalledWith(200, 'SIGTERM');
    expect(killSpy).not.toHaveBeenCalledWith(200, 'SIGKILL');
    killSpy.mockRestore();
  });

  it('--clean does not kill anything when the user declines', async () => {
    const readlineMod = await import('node:readline/promises');
    (readlineMod.createInterface as unknown as jest.Mock).mockReturnValue({
      question: jest.fn(async () => 'n'),
      close: jest.fn(),
    });
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => [
        { pid: 200, argv: [], cwd: '/orphan', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const killSpy = jest.spyOn(process, 'kill');
    await runInstallCli(['local', '--clean']);
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('--clean prints "No orphaned processes" when every live instance is the owner', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => ({ pid: 100, argv: [], cwd: '/owner' })),
      listLocalInstances: jest.fn(() => [
        { pid: 100, argv: [], cwd: '/owner', startedAt: Date.now(), alive: true },
      ]),
      listActiveStdioInstances: jest.fn(() => []),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    const killSpy = jest.spyOn(process, 'kill');
    await runInstallCli(['local', '--clean']);
    expect(getOutput()).toContain('No orphaned processes to clean up');
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('lists live --stdio processes alongside --local ones', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => [
        {
          pid: 300,
          sessionId: 'sess-a',
          argv: ['/opt/preflight/dist/index.js', '--stdio'],
          cwd: '/home/user/project',
          startedAt: Date.now() - 5000,
          alive: true,
        },
      ]),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    await runInstallCli(['local']);
    const output = getOutput();
    expect(output).toContain('1 --stdio MCP process(es) running');
    expect(output).toContain('PID 300');
    expect(output).toContain('sess-a');
    expect(output).toContain('/home/user/project');
    expect(output).toContain('restart Claude Code');
  });

  it('does not list a --stdio process whose heartbeat PID is dead', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => [
        {
          pid: 999999,
          sessionId: 'sess-dead',
          argv: [],
          cwd: null,
          startedAt: Date.now(),
          alive: false,
        },
      ]),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    await runInstallCli(['local']);
    expect(getOutput()).toContain('No --local or --stdio processes running');
  });

  it('--clean auto-kills a --stdio process whose recorded binary no longer exists on disk', async () => {
    const removeStdioHeartbeat = jest.fn();
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => [
        {
          pid: 300,
          sessionId: 'sess-orphan',
          argv: ['/opt/preflight-uninstalled/dist/index.js', '--stdio'],
          cwd: '/home/user/project',
          startedAt: Date.now(),
          alive: true,
        },
      ]),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat,
    }));
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    await runInstallCli(['local', '--clean']);
    expect(killSpy).toHaveBeenCalledWith(300, 'SIGTERM');
    expect(removeStdioHeartbeat).toHaveBeenCalledWith('sess-orphan');
    killSpy.mockRestore();
  });

  it('--clean does not touch a live --stdio process whose recorded binary still exists on disk', async () => {
    (LocalStore as unknown as jest.Mock).mockImplementation(() => ({
      getLiveLocalDashboardProcess: jest.fn(() => null),
      listLocalInstances: jest.fn(() => []),
      listActiveStdioInstances: jest.fn(() => [
        {
          // process.execPath is always a real, existing file — a safe stand-in
          // for "the binary is still on disk".
          pid: 300,
          sessionId: 'sess-fine',
          argv: [process.execPath],
          cwd: '/home/user/project',
          startedAt: Date.now(),
          alive: true,
        },
      ]),
      gcDeadLocalInstances: jest.fn(() => 0),
      unregisterLocalInstance: jest.fn(),
      removeStdioHeartbeat: jest.fn(),
    }));
    (fsMod.existsSync as jest.Mock).mockImplementation((p: unknown) => p === process.execPath);
    const killSpy = jest.spyOn(process, 'kill');
    await runInstallCli(['local', '--clean']);
    expect(killSpy).not.toHaveBeenCalledWith(300, 'SIGTERM');
    killSpy.mockRestore();
    (fsMod.existsSync as jest.Mock).mockImplementation(() => false);
  });
});

// ---------------------------------------------------------------------------
// preflight doctor
// ---------------------------------------------------------------------------

describe('preflight doctor', () => {
  let output: string[];
  beforeEach(() => {
    output = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => {
      output.push(String(s));
      return true;
    });
    jest.clearAllMocks();
    // Re-arm the mock after clearAllMocks resets implementations.
    mockedRunDiagnostics.mockResolvedValue([]);
  });

  afterEach(() => {
    process.exitCode = undefined;
    jest.restoreAllMocks();
  });

  function makeCheck(overrides: Partial<DiagnosticCheck>): DiagnosticCheck {
    return {
      check: 'Config valid',
      status: 'ok',
      detail: 'Config loaded',
      ...overrides,
    };
  }

  it('prints "All checks passed" and exits 0 when all checks pass', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'ok' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(output.join('')).toContain('All checks passed');
    expect(process.exitCode).toBeFalsy();
  });

  it('sets exit code 1 when a check fails', async () => {
    mockedRunDiagnostics.mockResolvedValue([
      makeCheck({ status: 'fail', detail: 'bad', fix: 'preflight install' }),
    ]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(process.exitCode).toBe(1);
  });

  it('sets exit code 2 when only warnings', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'warn', detail: 'mild' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(process.exitCode).toBe(2);
  });

  it('prints fix instructions for failing checks', async () => {
    mockedRunDiagnostics.mockResolvedValue([
      makeCheck({
        check: 'Hooks wired',
        status: 'fail',
        detail: 'missing',
        fix: 'preflight install',
      }),
    ]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(output.join('')).toContain('preflight install');
  });

  it('prints skip checks with a dash', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'skip', detail: 'macOS only' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(output.join('')).toContain('-');
  });

  it('sets exit code 2 (not 1) when daemon is not installed', async () => {
    mockedRunDiagnostics.mockResolvedValue([
      makeCheck({
        check: 'Daemon installed',
        status: 'warn',
        detail: 'com.preflight.dashboard.plist not found',
        fix: 'preflight setup',
      }),
    ]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor']);
    expect(process.exitCode).toBe(2);
  });

  it('outputs JSON when --json flag is passed', async () => {
    const checks = [
      makeCheck({ check: 'Config valid', status: 'ok' }),
      makeCheck({ check: 'Hooks wired', status: 'ok' }),
    ];
    mockedRunDiagnostics.mockResolvedValue(checks);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    const jsonOutput = output.join('');
    const parsed = JSON.parse(jsonOutput);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    expect(parsed.map((c: DiagnosticCheck) => c.check)).toEqual(['Config valid', 'Hooks wired']);
  });

  it('exits with 0 when --json and all checks pass', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'ok' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(process.exitCode).toBe(0);
  });

  it('exits with 1 when --json and a check fails', async () => {
    mockedRunDiagnostics.mockResolvedValue([
      makeCheck({ status: 'fail', detail: 'bad', fix: 'preflight install' }),
    ]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(process.exitCode).toBe(1);
  });

  it('exits with 2 when --json and only warnings', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'warn', detail: 'mild' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(process.exitCode).toBe(2);
  });

  it('does not print banner when --json is passed', async () => {
    mockedRunDiagnostics.mockResolvedValue([makeCheck({ status: 'ok' })]);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(output.join('')).not.toContain('Running diagnostics');
  });

  it('writes exactly one JSON line and nothing else when --json is passed', async () => {
    const checks = [makeCheck({ check: 'Config valid', status: 'ok' })];
    mockedRunDiagnostics.mockResolvedValue(checks);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(output.join('')).toBe(`${JSON.stringify(checks)}\n`);
  });

  it("loads the config's pricing, without the network refresh, before running checks", async () => {
    const config = {
      customPricingFile: '/test-home/pricing.json',
      pricingRefresh: true,
      storagePath: '/test-home/.newrelic-preflight',
    };
    mockedConfig.loadMcpConfig.mockReturnValue(config);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(mockedInitModelPricing).toHaveBeenCalledWith(config, { refresh: false });
    expect(mockedConfig.loadMcpConfig).toHaveBeenCalledWith(
      { config: expect.any(String) },
      { resolveSecrets: false },
    );
    expect(mockedInitModelPricing.mock.invocationCallOrder[0]).toBeLessThan(
      mockedRunDiagnostics.mock.invocationCallOrder[0],
    );
  });

  it('still runs the checks when the config cannot be loaded', async () => {
    mockedConfig.loadMcpConfig.mockImplementation(() => {
      throw new Error('bad config');
    });
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'doctor', '--json']);
    expect(mockedInitModelPricing).not.toHaveBeenCalled();
    expect(mockedRunDiagnostics).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// preflight validate
// ---------------------------------------------------------------------------

describe('preflight validate', () => {
  let output: string[];
  const mockedFsForValidate = fsMod as unknown as {
    existsSync: jest.Mock;
    readFileSync: jest.Mock;
  };

  beforeEach(() => {
    output = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => {
      output.push(String(s));
      return true;
    });
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.exitCode = undefined;
    jest.restoreAllMocks();
  });

  it('reports no config file found when the config path does not exist', async () => {
    mockedFsForValidate.existsSync.mockReturnValue(false);
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'validate']);
    expect(output.join('')).toContain('No config file found');
    expect(process.exitCode).toBeFalsy();
  });

  it('reports valid with no issues for a clean config', async () => {
    mockedFsForValidate.existsSync.mockReturnValue(true);
    mockedFsForValidate.readFileSync.mockReturnValue(
      JSON.stringify({ licenseKey: 'NRLIC-test', accountId: '12345' }),
    );
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'validate']);
    expect(output.join('')).toContain('Config is valid');
    expect(process.exitCode).toBeFalsy();
  });

  it('prints warnings and does not set an exit code for an unknown key', async () => {
    mockedFsForValidate.existsSync.mockReturnValue(true);
    mockedFsForValidate.readFileSync.mockReturnValue(JSON.stringify({ licenseKye: 'typo' }));
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'validate']);
    const joined = output.join('');
    expect(joined).toContain('Warning');
    expect(joined).toContain('1 warning');
    expect(process.exitCode).toBeFalsy();
  });

  it('prints errors and sets exit code 1 for invalid JSON', async () => {
    mockedFsForValidate.existsSync.mockReturnValue(true);
    mockedFsForValidate.readFileSync.mockReturnValue('{not valid json');
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync(['node', 'preflight', 'validate']);
    const joined = output.join('');
    expect(joined).toContain('Error');
    expect(joined).toContain('Config is invalid');
    expect(process.exitCode).toBe(1);
  });

  it('respects the --config flag for the file path', async () => {
    mockedFsForValidate.existsSync.mockImplementation(
      (p: unknown) => String(p) === '/custom/path/config.json',
    );
    mockedFsForValidate.readFileSync.mockReturnValue(JSON.stringify({ licenseKey: 'NRLIC-x' }));
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    await prog.parseAsync([
      'node',
      'preflight',
      'validate',
      '--config',
      '/custom/path/config.json',
    ]);
    expect(output.join('')).toContain('/custom/path/config.json');
    expect(output.join('')).toContain('Config is valid');
  });
});

// ---------------------------------------------------------------------------
// preflight setup
// ---------------------------------------------------------------------------

describe('preflight setup', () => {
  let output: string[];
  const ttyBefore = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
  const setTty = (value: boolean | undefined): void => {
    Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
  };

  beforeEach(() => {
    output = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => {
      output.push(String(s));
      return true;
    });
    jest.clearAllMocks();
    setTty(true);
  });

  afterEach(() => {
    process.exitCode = undefined;
    jest.restoreAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: ttyBefore.stdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: ttyBefore.stdout, configurable: true });
  });

  it('exits with a message instead of running the wizard without a terminal', async () => {
    setTty(undefined);
    await runInstallCli(['setup']);
    expect(output.join('')).toContain('`preflight setup` needs a terminal');
    expect(mockedSetupWizard.runSetupWizard).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('prints "Setup failed" and sets exitCode 1 when the wizard rejects', async () => {
    mockedSetupWizard.runSetupWizard.mockRejectedValue(new Error('boom'));
    await runInstallCli(['setup']);
    expect(output.join('')).toContain('Setup failed: boom');
    expect(process.exitCode).toBe(1);
  });

  it('prints nothing and leaves exitCode unset when the wizard resolves', async () => {
    mockedSetupWizard.runSetupWizard.mockResolvedValue(undefined);
    await runInstallCli(['setup']);
    expect(output.join('')).not.toContain('Setup failed');
    expect(process.exitCode).toBeFalsy();
  });

  it('passes staging: false to the wizard by default', async () => {
    mockedSetupWizard.runSetupWizard.mockResolvedValue(undefined);
    await runInstallCli(['setup']);
    expect(mockedSetupWizard.runSetupWizard).toHaveBeenCalledWith({ staging: false });
  });

  it('passes staging: true to the wizard when --staging is given', async () => {
    mockedSetupWizard.runSetupWizard.mockResolvedValue(undefined);
    await runInstallCli(['setup', '--staging']);
    expect(mockedSetupWizard.runSetupWizard).toHaveBeenCalledWith({ staging: true });
  });

  it('hides --staging from setup --help', async () => {
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    const helpText = prog.commands.find((c) => c.name() === 'setup')!.helpInformation();
    expect(helpText).not.toContain('--staging');
  });

  it('passes the retention preset to the wizard when --retention is given', async () => {
    mockedSetupWizard.runSetupWizard.mockResolvedValue(undefined);
    await runInstallCli(['setup', '--retention', 'soc2-audit']);
    expect(mockedSetupWizard.runSetupWizard).toHaveBeenCalledWith({
      staging: false,
      retention: 'soc2-audit',
    });
  });

  it('rejects an unknown --retention name before the wizard runs, listing the valid names', async () => {
    mockedSetupWizard.runSetupWizard.mockResolvedValue(undefined);
    jest.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const stderrWrites: string[] = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await expect(runInstallCli(['setup', '--retention', 'soc2'])).rejects.toThrow(
      'process.exit(1)',
    );

    const stderrText = stderrWrites.join('');
    expect(stderrText).toContain("'soc2' is invalid");
    expect(stderrText).toContain('default, gdpr-minimisation, soc2-audit, hipaa-audit, minimal');
    expect(mockedSetupWizard.runSetupWizard).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// --staging is hidden from --help across every command that supports it
// ---------------------------------------------------------------------------

describe('--staging is hidden from help everywhere it is supported', () => {
  it('setup, and (via createInstallProgram) any other install-CLI subcommand, never advertises --staging', async () => {
    const { createInstallProgram } = await import('./cli.js');
    const prog = createInstallProgram();
    for (const cmd of prog.commands) {
      expect(cmd.helpInformation()).not.toContain('--staging');
    }
  });
});

// ---------------------------------------------------------------------------
// Copilot install/uninstall
// ---------------------------------------------------------------------------

describe('kiro install/uninstall', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let mFs: {
    existsSync: jest.Mock;
    writeFileSync: jest.Mock;
    readFileSync: jest.Mock;
    realpathSync: jest.Mock;
  };
  const hooksPath = join(process.cwd(), '.kiro', 'hooks', 'preflight-observability.json');
  const otherHook = { name: 'Lint on save', trigger: 'PostToolUse' };

  const writtenHooks = (): unknown[] => {
    const call = mFs.writeFileSync.mock.calls.find((c: unknown[]) =>
      String(c[0]).includes('preflight-observability.json'),
    );
    return (JSON.parse(String(call?.[1])) as { hooks: unknown[] }).hooks;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mFs = fsMod as unknown as typeof mFs;
    mFs.existsSync.mockImplementation(() => false);
    mFs.readFileSync.mockImplementation(() => '{}');
    mFs.realpathSync.mockImplementation((p: unknown) => p);
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/usr/local/bin/preflight-collector');
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    exitSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('install --kiro writes the pre and post hooks into the current directory', async () => {
    await runInstallCli(['install', '--kiro']);
    expect(writtenHooks()).toEqual([
      expect.objectContaining({ name: 'Preflight: pre tool call', trigger: 'PreToolUse' }),
      expect.objectContaining({ name: 'Preflight: post tool call', trigger: 'PostToolUse' }),
    ]);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain(`Kiro hooks written: ${hooksPath}`);
  });

  it('install --kiro keeps hooks that are not Preflight entries', async () => {
    mFs.existsSync.mockImplementation((p: unknown) => p === hooksPath);
    mFs.readFileSync.mockImplementation(() =>
      JSON.stringify({ version: 'v1', hooks: [otherHook] }),
    );
    await runInstallCli(['install', '--kiro']);
    expect(writtenHooks()).toHaveLength(3);
    expect(writtenHooks()[0]).toEqual(otherHook);
  });

  it('install --kiro refuses to write when preflight-collector is not on PATH', async () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');
    expect(mFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('install --kiro rejects --copilot', async () => {
    await expect(runInstallCli(['install', '--kiro', '--copilot'])).rejects.toThrow(
      'process.exit(1)',
    );
    expect(mFs.writeFileSync).not.toHaveBeenCalled();
  });

  it('uninstall --kiro removes only the Preflight hooks', async () => {
    mFs.existsSync.mockImplementation((p: unknown) => p === hooksPath);
    mFs.readFileSync.mockImplementation(() =>
      JSON.stringify({
        version: 'v1',
        hooks: [otherHook, { name: 'Preflight: pre tool call', trigger: 'PreToolUse' }],
      }),
    );
    await runInstallCli(['uninstall', '--kiro']);
    expect(writtenHooks()).toEqual([otherHook]);
  });

  it('uninstall --kiro reports nothing to do when the hook file is absent', async () => {
    await runInstallCli(['uninstall', '--kiro']);
    expect(mFs.writeFileSync).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Nothing installed for Kiro');
  });

  it('uninstall --kiro rejects --copilot', async () => {
    await expect(runInstallCli(['uninstall', '--kiro', '--copilot'])).rejects.toThrow(
      'process.exit(1)',
    );
  });
});

describe('copilot install/uninstall', () => {
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let mFs: {
    existsSync: jest.Mock;
    writeFileSync: jest.Mock;
    readFileSync: jest.Mock;
    realpathSync: jest.Mock;
  };
  let mExec: { execFileSync: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    mFs = fsMod as unknown as {
      existsSync: jest.Mock;
      writeFileSync: jest.Mock;
      readFileSync: jest.Mock;
      realpathSync: jest.Mock;
    };
    mExec = childMod as unknown as { execFileSync: jest.Mock };
    mFs.existsSync.mockImplementation(() => false);
    mFs.readFileSync.mockImplementation(() => '{}');
    // An earlier describe block (handleUpdate/findRepoRoot tests) leaves
    // realpathSync pinned to a fixed unrelated return value via
    // mockReturnValue — clearAllMocks() doesn't undo that. Restore the
    // module mock's original identity behavior so writeJsonFile's symlink
    // guard sees real paths regardless of test execution order.
    mFs.realpathSync.mockImplementation((p: unknown) => p);
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    mockedCopilotHelper.detectCopilotHooksPath.mockReturnValue(
      `${homedir()}/.copilot/hooks/preflight.json`,
    );
    mockedCopilotHelper.detectVsCodeMcpPath.mockReturnValue(`${homedir()}/Code/User/mcp.json`);
    mockedCopilotHelper.detectVsCodeSettingsPath.mockReturnValue(
      `${homedir()}/Code/User/settings.json`,
    );
    mockedCopilotHelper.applyHookCollisionFix.mockReturnValue({
      applied: false,
      reason: 'claude-hooks-absent',
    });
    mockedCopilotHelper.installCopilotSdkExtension.mockReturnValue({
      action: 'unchanged',
    });
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit(${String(code)})`);
      });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    exitSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('always writes the Copilot hooks file, regardless of whether the copilot CLI is present', async () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    await runInstallCli(['install', '--copilot']);
    expect(mockedCopilotHelper.mergeCopilotHooksFile).toHaveBeenCalledWith(
      expect.anything(),
      '/usr/local/bin/preflight',
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Copilot hooks written');
  });

  it('skips CLI MCP registration and prints a clear message when the copilot CLI is not found', async () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    await runInstallCli(['install', '--copilot']);
    expect(mExec.execFileSync).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('copilot` CLI not found on PATH');
  });

  it('registers the MCP server via `copilot mcp add` with an argv array when the CLI is found', async () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/opt/homebrew/bin/copilot');
    mExec.execFileSync.mockImplementation(() => Buffer.from(''));

    await runInstallCli(['install', '--copilot', '--license-key', 'abc123', '--account-id', '456']);

    expect(mExec.execFileSync).toHaveBeenCalledWith(
      '/opt/homebrew/bin/copilot',
      ['mcp', 'remove', 'preflight'],
      { stdio: 'pipe' },
    );
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      '/opt/homebrew/bin/copilot',
      [
        'mcp',
        'add',
        'preflight',
        '--env',
        'MCP_CLIENT=copilot-sdk',
        '--env',
        'NEW_RELIC_LICENSE_KEY=abc123',
        '--env',
        'NEW_RELIC_ACCOUNT_ID=456',
        '--',
        '/usr/local/bin/preflight',
        '--stdio',
      ],
      { stdio: 'pipe' },
    );
  });

  it('never lets a license key with shell metacharacters be interpreted by a shell', async () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/opt/homebrew/bin/copilot');
    mExec.execFileSync.mockImplementation(() => Buffer.from(''));
    const dangerousKey = '`rm -rf /`; touch pwned; $(echo evil)';

    await runInstallCli([
      'install',
      '--copilot',
      '--license-key',
      dangerousKey,
      '--account-id',
      '456',
    ]);

    // execFileSync (never execSync/exec) with the key as one literal argv
    // element — no shell ever parses it, so the metacharacters are inert.
    const addCall = mExec.execFileSync.mock.calls.find(
      (c: unknown[]) => Array.isArray(c[1]) && (c[1] as unknown[]).includes('add'),
    );
    expect(addCall![1]).toContain(`NEW_RELIC_LICENSE_KEY=${dangerousKey}`);
  });

  describe('with an npm-installed copilot.cmd on Windows', () => {
    const originalPlatform = process.platform;
    const originalComSpec = process.env.ComSpec;
    const copilotCmd = 'C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\copilot.cmd';

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.ComSpec = 'C:\\Windows\\system32\\cmd.exe';
      mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(copilotCmd);
      mockedSchedule.resolveBinaryPath.mockReturnValue('C:\\Users\\Jo Doe\\npm\\preflight.cmd');
      // Node >= 18.20.2 refuses to spawn a .cmd without a shell (CVE-2024-27980).
      mExec.execFileSync.mockImplementation((file: unknown) => {
        if (/\.(?:cmd|bat)$/i.test(String(file))) throw new Error('spawnSync EINVAL');
        return Buffer.from('');
      });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalComSpec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = originalComSpec;
    });

    it('registers the MCP server through cmd.exe with every argument quoted', async () => {
      await runInstallCli([
        'install',
        '--copilot',
        '--license-key',
        'k&ey|^()',
        '--account-id',
        '456',
      ]);

      expect(mExec.execFileSync).toHaveBeenCalledWith(
        'C:\\Windows\\system32\\cmd.exe',
        [
          '/d',
          '/v:off',
          '/s',
          '/c',
          `""${copilotCmd}" "mcp" "add" "preflight" "--env" "MCP_CLIENT=copilot-sdk" "--env" "NEW_RELIC_LICENSE_KEY=k&ey|^()" "--env" "NEW_RELIC_ACCOUNT_ID=456" "--" "C:\\Users\\Jo Doe\\npm\\preflight.cmd" "--stdio""`,
        ],
        { stdio: 'pipe', windowsVerbatimArguments: true },
      );
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('Registered preflight with `copilot mcp add`');
    });

    it.each([
      ['a %', '%PATH%'],
      ['a "', 'k"ey'],
    ])(
      'refuses an argument holding %s instead of passing it to cmd.exe',
      async (_label, licenseKey) => {
        const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        await runInstallCli([
          'install',
          '--copilot',
          '--license-key',
          licenseKey,
          '--account-id',
          '456',
        ]);

        const cmdExeAdds = mExec.execFileSync.mock.calls.filter(
          (c: unknown[]) =>
            /cmd\.exe$/i.test(String(c[0])) && String((c[1] as string[])[4]).includes(' "add" '),
        );
        expect(cmdExeAdds).toEqual([]);
        const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
        expect(stderr).toContain('Could not register MCP server with the copilot CLI');
        stderrSpy.mockRestore();
      },
    );

    it('doubles a trailing backslash so it does not escape the closing quote', async () => {
      await runInstallCli([
        'install',
        '--copilot',
        '--license-key',
        'key\\',
        '--account-id',
        '456',
      ]);

      expect(mExec.execFileSync).toHaveBeenCalledWith(
        'C:\\Windows\\system32\\cmd.exe',
        [
          '/d',
          '/v:off',
          '/s',
          '/c',
          `""${copilotCmd}" "mcp" "add" "preflight" "--env" "MCP_CLIENT=copilot-sdk" "--env" "NEW_RELIC_LICENSE_KEY=key\\\\" "--env" "NEW_RELIC_ACCOUNT_ID=456" "--" "C:\\Users\\Jo Doe\\npm\\preflight.cmd" "--stdio""`,
        ],
        { stdio: 'pipe', windowsVerbatimArguments: true },
      );
    });

    it('runs a copilot.bat through cmd.exe too', async () => {
      const copilotBat = 'C:\\tools\\copilot.bat';
      mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(copilotBat);
      await runInstallCli(['uninstall', '--copilot', '--yes']);

      expect(mExec.execFileSync).toHaveBeenCalledWith(
        'C:\\Windows\\system32\\cmd.exe',
        ['/d', '/v:off', '/s', '/c', `""${copilotBat}" "mcp" "remove" "preflight""`],
        { stdio: 'pipe', windowsVerbatimArguments: true },
      );
      expect(mExec.execFileSync).not.toHaveBeenCalledWith(
        copilotBat,
        expect.anything(),
        expect.anything(),
      );
    });

    it('unregisters through cmd.exe on uninstall', async () => {
      await runInstallCli(['uninstall', '--copilot', '--yes']);

      expect(mExec.execFileSync).toHaveBeenCalledWith(
        'C:\\Windows\\system32\\cmd.exe',
        ['/d', '/v:off', '/s', '/c', `""${copilotCmd}" "mcp" "remove" "preflight""`],
        { stdio: 'pipe', windowsVerbatimArguments: true },
      );
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
      expect(output).toContain('Removed preflight from `copilot mcp list`');
    });
  });

  it('skips VS Code steps gracefully when the VS Code user directory is not found', async () => {
    mFs.existsSync.mockImplementation(() => false);
    await runInstallCli(['install', '--copilot']);
    expect(mockedCopilotHelper.mergeVsCodeMcpConfig).not.toHaveBeenCalled();
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('VS Code user directory not found');
  });

  it('writes the VS Code MCP entry and settings when the VS Code user directory exists', async () => {
    mFs.existsSync.mockImplementation(() => true);
    await runInstallCli(['install', '--copilot']);
    expect(mockedCopilotHelper.mergeVsCodeMcpConfig).toHaveBeenCalled();
    expect(mockedCopilotHelper.mergeVsCodeSettings).toHaveBeenCalledWith(expect.anything(), {
      enableAgentDebugLog: true,
    });
  });

  it('calls applyHookCollisionFix unconditionally, marking copilotHooksJustInstalled', async () => {
    await runInstallCli(['install', '--copilot']);
    expect(mockedCopilotHelper.applyHookCollisionFix).toHaveBeenCalledWith(
      expect.objectContaining({ copilotHooksJustInstalled: true }),
    );
  });

  it('rejects --copilot combined with --windows-cc', async () => {
    await expect(runInstallCli(['install', '--copilot', '--windows-cc'])).rejects.toThrow(
      'process.exit(1)',
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('cannot be combined with');
  });

  it('rejects --copilot combined with --linux-cc', async () => {
    await expect(runInstallCli(['install', '--copilot', '--linux-cc'])).rejects.toThrow(
      'process.exit(1)',
    );
  });

  it('uninstall --copilot reports nothing to do when no Copilot config exists', async () => {
    mFs.existsSync.mockImplementation(() => false);
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    await runInstallCli(['uninstall', '--copilot', '--yes']);
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Nothing installed for Copilot');
  });

  it('uninstall --copilot removes the hooks file and MCP entry when present, with --yes skipping confirmation', async () => {
    mFs.existsSync.mockImplementation(() => true);
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/opt/homebrew/bin/copilot');
    mExec.execFileSync.mockImplementation(() => Buffer.from(''));

    await runInstallCli(['uninstall', '--copilot', '--yes']);

    expect(mockedCopilotHelper.removeCopilotHooksFile).toHaveBeenCalled();
    expect(mockedCopilotHelper.removeVsCodeMcpConfig).toHaveBeenCalled();
    expect(mExec.execFileSync).toHaveBeenCalledWith(
      '/opt/homebrew/bin/copilot',
      ['mcp', 'remove', 'preflight'],
      { stdio: 'pipe' },
    );
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(output).toContain('Uninstall complete');
  });

  it('rejects uninstall --copilot combined with --windows-cc', async () => {
    await expect(runInstallCli(['uninstall', '--copilot', '--windows-cc'])).rejects.toThrow(
      'process.exit(1)',
    );
  });

  it('rejects uninstall --copilot combined with --daemon', async () => {
    await expect(runInstallCli(['uninstall', '--copilot', '--daemon'])).rejects.toThrow(
      'process.exit(1)',
    );
  });
});

describe('install notice for a deprecated platform', () => {
  let output: string[];

  beforeEach(() => {
    jest.clearAllMocks();
    output = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((s) => {
      output.push(String(s));
      return true;
    });
    mockedSchedule.resolveBinaryPath.mockReturnValue('/usr/local/bin/preflight');
    mockedHelper.detectSettingsPath.mockReturnValue(`${homedir()}/.claude/settings.json`);
    mockedHelper.detectMcpConfigPath.mockReturnValue(`${homedir()}/.mcp.json`);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('tells a user detected as Amazon Q the platform is deprecated and names Kiro CLI', async () => {
    jest.spyOn(PlatformRegistry.prototype, 'peek').mockReturnValue(new AmazonQAdapter());
    await runInstallCli(['install']);
    const text = output.join('');
    expect(text).toContain('Amazon Q Developer CLI is deprecated');
    expect(text).toContain('Kiro CLI');
    expect(text).toContain('preflight install --kiro');
  });

  it('prints no notice with --kiro even when the environment detects Amazon Q', async () => {
    jest.spyOn(PlatformRegistry.prototype, 'peek').mockReturnValue(new AmazonQAdapter());
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/usr/local/bin/preflight-collector');
    await runInstallCli(['install', '--kiro']).catch(() => undefined);
    expect(output.join('')).not.toContain('deprecated');
  });

  it('prints no notice for a platform that is not deprecated', async () => {
    jest.spyOn(PlatformRegistry.prototype, 'peek').mockReturnValue(new ClaudeCodeAdapter());
    await runInstallCli(['install']);
    expect(output.join('')).not.toContain('deprecated');
  });
});
