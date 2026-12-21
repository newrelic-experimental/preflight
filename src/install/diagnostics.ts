import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { platform } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

import { createLogger } from '../core/index.js';
import { checkNodeVersion, MIN_SUPPORTED_NODE_MAJOR } from './node-version-check.js';
import { isNewerVersion, fetchLatestNpmVersion } from './npm-version-check.js';
import { VERSION } from '../version.js';
import { withClaudeSettingsEnv } from '../lib/claude-settings-env.js';
import { localDateKey } from '../lib/date.js';
import { getEventsApiUrl, resolveRegion } from '../core/transport/http-client.js';
import { effectiveCollectorHost } from '../transport/tier-types.js';

import {
  validateConfigFile,
  loadMcpConfig,
  DEFAULT_STORAGE_PATH,
  resolveCompanionMode,
  findReceiverDoubleCount,
  type ResolvedCompanionMode,
} from '../config.js';
import type { McpServerConfig } from '../config.js';
import { getDashboardDaemonStatus, findExecutableNodeDir, getScheduleStatus } from './schedule.js';
import { detectUpdateSupport, upgradeCommandFor } from './update-support.js';
import { HOOK_EVENT_TYPES, type HookEventType } from '../hook-subcommands.js';
import {
  detectSettingsPath,
  entryContainsNrObserve,
  entryHasAnyCommandHook,
  HOOK_SUBCOMMAND_PATTERN,
  NR_HOOK_RE,
} from './install-helper.js';
import { isWsl, resolveWindowsHome } from './platform.js';
import { checkMcpRegistration } from './claude-mcp-check.js';
import { LocalStore, SessionStore } from '../storage/index.js';
import { lastActivityMs } from '../storage/session-window.js';
import { createDefaultRegistry, getDeprecationNotice } from '../platforms/index.js';
import { resolvePricing } from '../metrics/pricing-overlay.js';
import {
  describeReason,
  IGNORED_TURN_ON_NOTE,
  ignoredTurnOn,
  resolveUsageReports,
} from '../usage-reports/resolve.js';
import { readConsent, usageReportsDir } from '../usage-reports/state.js';
import { SHOW_COMMAND } from '../usage-reports/constants.js';

const logger = createLogger('diagnostics');

export interface DiagnosticCheck {
  readonly check: string;
  readonly status: 'ok' | 'warn' | 'fail' | 'skip';
  readonly detail: string;
  readonly fix?: string;
}

// Context derived from the config check that downstream checks need.
type DiagnosticsContext = {
  readonly storagePath: string;
  // Non-null when the NR reachability check should be skipped; the string is
  // used verbatim as the skip detail so the message is accurate for each cause
  // (absent file, config errors, local mode, missing licenseKey).
  readonly nrSkipReason: string | null;
  // Raw file.mode, for checkTelemetryMode's source reporting — see validateConfigFile.
  readonly fileMode: string | undefined;
  // Raw file.companionMode, for checkCompanionMode's source reporting — see validateConfigFile.
  readonly fileCompanionMode: boolean | undefined;
};

function checkConfigValid(
  configPath: string,
  runtimeStoragePath: string | undefined,
): { check: DiagnosticCheck; context: DiagnosticsContext } {
  const validation = validateConfigFile(configPath);
  // Prioritise the caller's runtime-resolved value (env-var-wins, matching
  // loadMcpConfig priority) over the file value so the Storage writable check
  // tests the same path the MCP server actually writes to. Falls back to the
  // file value, then the default. Use || (not ??) so an empty string is treated
  // like a missing value and falls through to the next tier.
  const storagePath = runtimeStoragePath || validation.storagePath || DEFAULT_STORAGE_PATH;
  const effectiveMode = validation.mode ?? 'cloud';
  const licenseKeyEnv = process.env.NEW_RELIC_LICENSE_KEY;
  // Use .trim() so a whitespace-only value (e.g. '   ') is treated as absent,
  // preventing a false-positive NR reachability result when the key is invalid.
  const hasLicenseKey = validation.hasLicenseKey || Boolean(licenseKeyEnv?.trim());
  // Only skip the NR check for structural problems (no file, or file is unparseable).
  // Zod type errors on unrelated fields do not affect reachability — the derived
  // effectiveMode and hasLicenseKey values below still hold even when other fields
  // fail validation, so the check can run and surface connectivity issues in parallel.
  const nrSkipReason = !validation.fileExists
    ? 'Skipped (no config file — run preflight setup first)'
    : validation.malformed
      ? 'Skipped (config could not be parsed — fix issues above first)'
      : effectiveMode === 'local'
        ? 'Skipped (mode: local)'
        : !hasLicenseKey
          ? licenseKeyEnv !== undefined
            ? 'Skipped (NEW_RELIC_LICENSE_KEY is set but empty or blank — add a valid key)'
            : 'Skipped (licenseKey not configured — set NEW_RELIC_LICENSE_KEY or add to config)'
          : null;

  let check: DiagnosticCheck;
  if (!validation.fileExists) {
    check = {
      check: 'Config valid',
      status: 'warn',
      detail: `No config file at ${configPath} — defaults will apply.`,
      fix: 'preflight setup',
    };
  } else if (validation.errors.length > 0) {
    check = {
      check: 'Config valid',
      status: 'fail',
      detail: validation.errors.join('; '),
      fix: 'Fix the fields listed above, then restart.',
    };
  } else if (validation.warnings.length > 0) {
    check = {
      check: 'Config valid',
      status: 'warn',
      detail: validation.warnings.join('; '),
    };
  } else {
    check = {
      check: 'Config valid',
      status: 'ok',
      detail: `Config loaded from ${configPath}`,
    };
  }

  return {
    check,
    context: {
      storagePath,
      nrSkipReason,
      fileMode: validation.mode,
      fileCompanionMode: validation.companionMode,
    },
  };
}

type LoadedConfig =
  | { readonly ok: true; readonly config: Readonly<McpServerConfig> }
  | { readonly ok: false; readonly message: string };

// Loaded through the real loader, not a re-derived approximation. Helpers run
// only for `doctor`: the dashboard polls this route, and a Keychain or `op`
// helper could prompt on every poll and block the server's event loop.
function loadConfigForDiagnostics(configPath: string, resolveSecrets: boolean): LoadedConfig {
  try {
    return { ok: true, config: loadMcpConfig({ config: configPath }, { resolveSecrets }) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Reports the mode the running server would actually resolve plus which of
// env/file/default produced it. Also the only place a
// licenseKey-without-explicit-mode config (loadMcpConfig's fail-closed throw,
// see config.ts) surfaces to `doctor` instead of crashing it with a stack trace.
function checkTelemetryMode(loaded: LoadedConfig, fileMode: string | undefined): DiagnosticCheck {
  const envMode = process.env.NR_AI_MODE;
  const source =
    envMode !== undefined && envMode !== ''
      ? 'env NR_AI_MODE'
      : fileMode !== undefined
        ? 'config file'
        : 'default (local)';
  if (loaded.ok) {
    return {
      check: 'Telemetry mode',
      status: 'ok',
      detail: `Resolved to '${loaded.config.mode}' (source: ${source})`,
    };
  }
  // loadMcpConfig can throw for reasons that have nothing to do with mode
  // (invalid accountId, a literal "null" licenseKey, a failing secret helper
  // command, etc.) — those aren't caught by the "Config valid" check above
  // (its Zod schema doesn't validate those runtime-only rules), so still
  // surface them here rather than dropping them, but don't imply the mode
  // itself is at fault.
  const { message } = loaded;
  const isModeError = message.includes('no explicit mode');
  return {
    check: 'Telemetry mode',
    status: 'fail',
    detail: isModeError ? message : `Could not resolve config to determine mode: ${message}`,
    fix: 'Apply the remedy named in the message, then re-run doctor.',
  };
}

function checkSecretSources(loaded: LoadedConfig): DiagnosticCheck {
  if (!loaded.ok) {
    return {
      check: 'Secret sources',
      status: 'skip',
      detail: 'Skipped (config could not be resolved — see Telemetry mode)',
    };
  }
  return {
    check: 'Secret sources',
    status: 'ok',
    detail: Object.entries(loaded.config.secretSources)
      .map(([field, source]) => `${field}: ${source}`)
      .join(', '),
  };
}

function checkCompanionMode(
  fileValue: boolean | undefined,
  storagePath: string,
  loaded: LoadedConfig,
): DiagnosticCheck {
  const check = describeCompanionMode(fileValue, storagePath);
  const doubleCount = loaded.ok
    ? findReceiverDoubleCount(withClaudeSettingsEnv(process.env), loaded.config)
    : null;
  if (!doubleCount) return check;
  const grpc = doubleCount.grpc
    ? ' Claude Code is set to export over gRPC, which the receiver does not accept; switch it to http/protobuf.'
    : '';
  return {
    ...check,
    status: 'warn',
    detail: `${check.detail} Claude Code exports metrics to Preflight's OTLP receiver, which forwards to New Relic, while companion mode is off. If that proxy forwards them, New Relic counts cost twice. Set companionMode: true (or NR_AI_COMPANION_MODE=true) when it does.${grpc}`,
  };
}

function describeCompanionMode(
  fileValue: boolean | undefined,
  storagePath: string,
): DiagnosticCheck {
  const shell = resolveCompanionMode(withClaudeSettingsEnv(process.env), fileValue);
  const shellText = `${shell.value} (source: ${shell.source})`;
  const servers = listRunningServerCompanionModes(storagePath);

  if (servers.length === 0) {
    return {
      check: 'Companion mode',
      status: 'ok',
      detail: `Resolved to ${shellText} from this shell's environment and Claude Code settings; no running Preflight MCP server to confirm.`,
    };
  }

  const serverText = servers
    .map((s) => `${s.mode.value} (source: ${s.mode.source}, PID ${s.pid})`)
    .join('; ');
  const differs = servers.some((s) => s.mode.value !== shell.value);
  return {
    check: 'Companion mode',
    status: 'ok',
    detail: `Running MCP server resolved ${serverText}.${
      differs ? ` This shell would resolve ${shellText}.` : ''
    }`,
  };
}

function listRunningServerCompanionModes(
  storagePath: string,
): Array<{ pid: number; mode: ResolvedCompanionMode }> {
  try {
    return new LocalStore(storagePath)
      .listActiveStdioInstances()
      .flatMap((i) => (i.alive && i.companionMode ? [{ pid: i.pid, mode: i.companionMode }] : []));
  } catch (err) {
    logger.debug('Could not list running MCP servers for companion mode', { error: String(err) });
    return [];
  }
}

const UNPRICED_LOOKBACK_DAYS = 7;
const DAY_MS = 86_400_000;

// Reads the process's pricing state as it stands; it never loads pricing itself,
// because the running server calls runDiagnostics from /api/diagnostics.
// Each entry point calls initModelPricing() first.
export function checkUnpricedModels(storagePath: string): DiagnosticCheck {
  const name = 'Unpriced models';
  try {
    const since = new Date();
    since.setDate(since.getDate() - UNPRICED_LOOKBACK_DAYS);
    const sinceKey = localDateKey(since.getTime());
    // A resumed session keeps its start-date filename, so also read the files
    // written since. Filename dates are UTC, so reach back a day.
    const sessions = new SessionStore({ storagePath }).loadAllSessions({
      since: new Date(since.getTime() - DAY_MS),
      includeModifiedSince: since,
    });

    // A session that started in the window counts whole, since some of its calls
    // can be on no day. An older one counts only its calls on days in the window,
    // or all of them on its latest day when it has no day buckets.
    const callsByModel = new Map<string, number>();
    for (const session of sessions) {
      const startedIn = localDateKey(session.startTime) >= sinceKey;
      const byDay = (!startedIn && session.unpricedByDay) || {
        [localDateKey(lastActivityMs(session))]: session.unpricedByModel ?? {},
      };
      for (const [day, byModel] of Object.entries(byDay)) {
        if (day < sinceKey) continue;
        for (const [model, usage] of Object.entries(byModel)) {
          callsByModel.set(model, (callsByModel.get(model) ?? 0) + usage.calls);
        }
      }
    }

    // A later alias or pricing refresh can price a model that was unpriced when
    // its session was saved, so re-resolve instead of trusting the summary.
    const stillUnpriced = [...callsByModel].filter(([model]) => resolvePricing(model) === null);
    if (stillUnpriced.length === 0) {
      return { check: name, status: 'ok', detail: 'No unpriced models in recent sessions.' };
    }

    const models = stillUnpriced
      .map(([model, calls]) => `${model} (${calls} ${calls === 1 ? 'call' : 'calls'})`)
      .sort()
      .join(', ');
    return {
      check: name,
      status: 'warn',
      detail: `Sessions in the last ${UNPRICED_LOOKBACK_DAYS} days used models with no price, so their cost is reported as $0: ${models}.`,
      fix: 'Map each model to a priced one with the `aliases` object in your customPricingFile (see docs/ADVANCED.md, "Model name matching").',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { check: name, status: 'skip', detail: `Could not read session history: ${message}` };
  }
}

function checkDaemon(): DiagnosticCheck[] {
  if (platform() !== 'darwin') {
    return [
      { check: 'Daemon installed', status: 'skip', detail: 'Daemon management is macOS-only.' },
      { check: 'Daemon node path', status: 'skip', detail: 'Daemon management is macOS-only.' },
    ];
  }

  const daemonStatus = getDashboardDaemonStatus();

  if (!daemonStatus.installed) {
    return [
      {
        check: 'Daemon installed',
        status: 'warn',
        detail:
          'com.preflight.dashboard.plist not found — dashboard will only run when Claude Code is open.',
        fix: 'preflight setup (optional: install the always-on background daemon)',
      },
      {
        check: 'Daemon node path',
        status: 'skip',
        detail: 'Daemon not installed — install first.',
      },
    ];
  }

  if (!daemonStatus.readable) {
    return [
      {
        check: 'Daemon installed',
        status: 'warn',
        detail: 'com.preflight.dashboard.plist found but could not be read',
        fix: 'preflight uninstall --daemon, then preflight setup (answer Y to the daemon prompt)',
      },
      {
        check: 'Daemon node path',
        status: 'skip',
        detail: 'Plist unreadable — daemon status could not be verified.',
      },
    ];
  }

  const installedCheck: DiagnosticCheck = {
    check: 'Daemon installed',
    status: 'ok',
    detail: 'com.preflight.dashboard.plist found',
  };

  if (!daemonStatus.envPath) {
    return [
      installedCheck,
      {
        check: 'Daemon node path',
        status: 'warn',
        detail: 'Daemon plist predates node-path injection — node upgrades may break it',
        fix: 'preflight uninstall --daemon, then preflight setup (answer Y to the daemon prompt)',
      },
    ];
  }

  const plistDirs = daemonStatus.envPath.split(':').filter(Boolean);
  const { dir: nodeDir, hasNonExecutable } = findExecutableNodeDir(plistDirs);

  let nodePathCheck: DiagnosticCheck;
  if (nodeDir !== null) {
    nodePathCheck = {
      check: 'Daemon node path',
      status: 'ok',
      detail: 'node binary found in plist PATH',
    };
  } else if (hasNonExecutable) {
    nodePathCheck = {
      check: 'Daemon node path',
      status: 'fail',
      detail: 'node binary found in plist PATH but is not executable',
      fix: 'Check node permissions (chmod +x <node>), or reinstall: preflight uninstall --daemon && preflight setup',
    };
  } else {
    nodePathCheck = {
      check: 'Daemon node path',
      status: 'fail',
      detail: 'No executable node binary found in plist PATH dirs',
      fix: 'preflight uninstall --daemon, then preflight setup (answer Y to the daemon prompt)',
    };
  }

  return [installedCheck, nodePathCheck];
}

function checkUpdateSchedule(): DiagnosticCheck {
  const name = 'Update schedule';
  if (platform() !== 'darwin') {
    return { check: name, status: 'skip', detail: 'Update scheduling is macOS-only.' };
  }
  if (!getScheduleStatus().installed) {
    return { check: name, status: 'ok', detail: 'No update schedule installed.' };
  }
  const support = detectUpdateSupport();
  if (support.supported) {
    return { check: name, status: 'ok', detail: 'com.preflight.update.plist found' };
  }
  return {
    check: name,
    status: 'warn',
    detail:
      'com.preflight.update.plist is installed, but `preflight update` cannot run on this install (not a source clone), so the daily job fails every run.',
    fix: `preflight schedule --disable, then upgrade with: ${upgradeCommandFor(support.blocker)}`,
  };
}

/** The settings.json hook keys this diagnostic checks — the installer's own set. */
type ClaudeSettingsHooks = Partial<Record<HookEventType, unknown>>;

// Captures the binary path portion of an installed NR hook command, e.g.
// `"/Users/x/.nvm/.../bin/preflight-collector" pre-tool` -> group 1 =
// `/Users/x/.nvm/.../bin/preflight-collector`. Handles both quoted and
// unquoted forms (see generateHookEntries() in install-helper.ts).
const HOOK_COMMAND_PATH_RE = new RegExp(`^"?(.+?)"?\\s+(?:${HOOK_SUBCOMMAND_PATTERN})$`);

/**
 * A warning when the platform being checked is deprecated. The platform is the
 * one named with `--platform`, else the one the environment detects. Returns
 * `null` for any other tier, so the check only appears when it has something to say.
 */
function checkPlatformSupport(platform: string | undefined): DiagnosticCheck | null {
  const registry = createDefaultRegistry();
  const adapter =
    platform === undefined
      ? registry.peek()
      : registry.getRegistered().find((a) => a.platformName === platform);
  const notice = adapter ? getDeprecationNotice(adapter) : undefined;
  if (!adapter || notice === undefined) return null;
  return {
    check: 'Platform support',
    status: 'warn',
    detail: `${adapter.platformName} is deprecated`,
    fix: notice,
  };
}

function checkHooksWired(settingsPaths: string[], platform: string | undefined): DiagnosticCheck {
  if (platform !== undefined && platform !== 'claude-code') {
    const registry = createDefaultRegistry();
    const known = registry.getRegistered().map((a) => a.platformName);
    if (!known.includes(platform)) {
      return {
        check: 'Hooks wired',
        status: 'fail',
        detail: `Unknown platform "${platform}". Supported: ${known.join(', ')}`,
      };
    }
    return {
      check: 'Hooks wired',
      status: 'warn',
      detail: `This check only validates Claude Code's settings.json — not applicable to "${platform}"`,
      fix: `Verify manually: confirm ${platform}'s own hook or MCP config invokes preflight-collector (or reports via MCP), then tail ~/.newrelic-preflight/buffer-*.jsonl while using ${platform} to confirm events actually arrive.`,
    };
  }

  const anyPathExists = settingsPaths.some(existsSync);
  const nrWired = new Set<HookEventType>();
  const anyWired = new Set<HookEventType>();
  const parseErrorPaths: string[] = [];
  let anyParsed = false;

  for (const sp of settingsPaths) {
    if (!existsSync(sp)) continue;
    try {
      const settings = JSON.parse(readFileSync(sp, 'utf-8')) as Record<string, unknown>;
      anyParsed = true;
      const hooks = settings.hooks as ClaudeSettingsHooks | undefined;
      for (const hookType of HOOK_EVENT_TYPES) {
        const entries = hooks?.[hookType];
        if (!Array.isArray(entries)) continue;
        if (entries.some(entryContainsNrObserve)) nrWired.add(hookType);
        if (entries.some(entryHasAnyCommandHook)) anyWired.add(hookType);
      }
    } catch (err) {
      logger.debug('settings file could not be parsed — treating as not wired', { err, path: sp });
      parseErrorPaths.push(sp);
    }
  }

  if (!anyPathExists) {
    return {
      check: 'Hooks wired',
      status: 'fail',
      detail: `Settings file not found: ${settingsPaths.join(' or ')}`,
      fix: 'preflight install',
    };
  }

  if (HOOK_EVENT_TYPES.every((hookType) => nrWired.has(hookType))) {
    const malformedNote =
      parseErrorPaths.length > 0 ? `; ${parseErrorPaths.join(' and ')} could not be parsed` : '';
    return {
      check: 'Hooks wired',
      status: parseErrorPaths.length > 0 ? 'warn' : 'ok',
      detail: `${HOOK_EVENT_TYPES.join(', ')} hooks found${malformedNote}`,
      ...(parseErrorPaths.length > 0 && {
        fix: 'Fix or delete the malformed file(s), then run: preflight install',
      }),
    };
  }

  if (!anyParsed) {
    const plural = parseErrorPaths.length > 1 ? 'files' : 'file';
    return {
      check: 'Hooks wired',
      status: 'fail',
      detail: `Settings ${plural} could not be parsed (malformed JSON): ${parseErrorPaths.join(' and ')}`,
      fix: 'Fix or delete the malformed file(s), then run: preflight install',
    };
  }

  // Determine which event types are missing the official NR collector hook.
  const missingNrEvents = HOOK_EVENT_TYPES.filter((hookType) => !nrWired.has(hookType));
  const customEvents = missingNrEvents.filter((hookType) => anyWired.has(hookType));
  const trulyMissingEvents = missingNrEvents.filter((hookType) => !anyWired.has(hookType));

  const searched = settingsPaths.filter(existsSync).join(' or ');
  const malformedNote =
    parseErrorPaths.length > 0 ? `; ${parseErrorPaths.join(' and ')} could not be parsed` : '';

  // All missing NR hooks have some other hook command — likely a custom wrapper.
  if (trulyMissingEvents.length === 0) {
    return {
      check: 'Hooks wired',
      status: 'warn',
      detail: `${customEvents.join(' and ')} ${customEvents.length > 1 ? 'have' : 'has'} a custom hook command in ${searched} — verify it calls preflight-collector${malformedNote}`,
      fix: 'Run preflight install to use the official hooks, or confirm your script forwards each hook event to preflight-collector',
    };
  }

  // At least one event type has no hook command at all — this is a real misconfiguration.
  const customNote =
    customEvents.length > 0
      ? `; ${customEvents.join(' and ')} ${customEvents.length > 1 ? 'have' : 'has'} a custom hook (verify it calls preflight-collector)`
      : '';
  return {
    check: 'Hooks wired',
    status: 'fail',
    detail: `${trulyMissingEvents.join(' and ')} not found in ${searched}${customNote}${malformedNote}`,
    fix: 'preflight install',
  };
}

/**
 * Returns the raw installed hook command string (e.g.
 * `"/abs/path/preflight-collector" pre-tool`) from the first settings file
 * that has one, or null if no NR hook is installed anywhere. Mirrors the
 * parsing checkHooksWired() already does, but returns the command text
 * itself instead of a boolean — checkHooksWired() only needs booleans.
 */
function extractInstalledHookCommand(settingsPaths: string[]): string | null {
  for (const sp of settingsPaths) {
    if (!existsSync(sp)) continue;
    let settings: Record<string, unknown>;
    try {
      settings = JSON.parse(readFileSync(sp, 'utf-8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const hooks = settings.hooks as ClaudeSettingsHooks | undefined;
    for (const hookType of HOOK_EVENT_TYPES) {
      const entries = hooks?.[hookType];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null) continue;
        const commandHooks = (entry as Record<string, unknown>).hooks;
        if (!Array.isArray(commandHooks)) continue;
        for (const h of commandHooks) {
          if (typeof h !== 'object' || h === null) continue;
          const command = (h as Record<string, unknown>).command;
          if (typeof command === 'string' && NR_HOOK_RE.test(command)) {
            return command;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Resolves symlinks, so a version-manager alias directory (fnm or nvm `default`) compares
 * equal to the install it points at.
 */
function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function checkHookNodePath(settingsPaths: string[], platform: string | undefined): DiagnosticCheck {
  if (platform !== undefined && platform !== 'claude-code') {
    return {
      check: 'Hook node path',
      status: 'skip',
      detail: `This check only validates Claude Code's settings.json — not applicable to "${platform}"`,
    };
  }

  const command = extractInstalledHookCommand(settingsPaths);
  if (command === null) {
    return {
      check: 'Hook node path',
      status: 'skip',
      detail: 'No installed preflight hook found — see the "Hooks wired" check above.',
    };
  }

  const match = HOOK_COMMAND_PATH_RE.exec(command);
  const hookPath = match?.[1] ?? null;
  if (hookPath === null || !isAbsolute(hookPath)) {
    return {
      check: 'Hook node path',
      status: 'skip',
      detail:
        'Installed hook uses a bare command name (not an absolute path) — cannot check for a colocated node binary.',
    };
  }

  const hookDir = dirname(hookPath);
  const { dir: nodeDir, hasNonExecutable } = findExecutableNodeDir([hookDir]);

  if (nodeDir === null && hasNonExecutable) {
    return {
      check: 'Hook node path',
      status: 'fail',
      detail: `node binary found next to the installed hook (${hookDir}) but is not executable`,
      fix: 'Check node permissions (chmod +x <node>), or reinstall: preflight setup',
    };
  } else if (nodeDir === null) {
    return {
      check: 'Hook node path',
      status: 'fail',
      detail: `No executable node binary found next to the installed hook (${hookDir}) — the hook may fail to start.`,
      fix: 'preflight setup (re-run install to refresh the hook path)',
    };
  }

  const currentNodeDir = dirname(process.execPath);
  if (canonicalDir(nodeDir) !== canonicalDir(currentNodeDir)) {
    return {
      check: 'Hook node path',
      status: 'warn',
      detail:
        `Hook's colocated node binary (${nodeDir}) differs from the Node currently running doctor ` +
        `(${currentNodeDir}) — the nvm default may have changed since install. This is a proxy check ` +
        "based on where nvm/Homebrew colocate binaries, not a guarantee of what Claude Code's own hook " +
        'subprocess resolves at runtime.',
      fix: 'preflight setup (re-run install to refresh the hook path)',
    };
  }

  return {
    check: 'Hook node path',
    status: 'ok',
    detail: `node binary found next to the installed hook (${nodeDir}), matching the current Node install`,
  };
}

function checkStorageWritable(storagePath: string): DiagnosticCheck {
  if (!existsSync(storagePath)) {
    return {
      check: 'Storage writable',
      status: 'fail',
      detail: `Directory not found: ${storagePath}`,
      fix: `mkdir -p ${storagePath} && chmod 700 ${storagePath}`,
    };
  }

  // accessSync(W_OK) alone can't distinguish a writable file from a writable
  // directory — it succeeds for both. A file here (e.g. from a corrupted
  // install or a race during a prior partial install) would otherwise report
  // 'ok' while LocalStore's mkdirSync() calls fail downstream with ENOTDIR.
  let isDirectory: boolean;
  try {
    isDirectory = statSync(storagePath).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    return {
      check: 'Storage writable',
      status: 'fail',
      detail: `Storage path exists but is not a directory: ${storagePath}`,
      fix: `rm ${storagePath} && mkdir -p ${storagePath} && chmod 700 ${storagePath}`,
    };
  }

  try {
    accessSync(storagePath, constants.W_OK);
    return { check: 'Storage writable', status: 'ok', detail: `${storagePath} is writable` };
  } catch {
    return {
      check: 'Storage writable',
      status: 'fail',
      detail: `Directory exists but is not writable: ${storagePath}`,
      fix: `chmod 700 ${storagePath}`,
    };
  }
}

/**
 * The events-API hosts the config's NR tiers send to, resolved the way the
 * sender resolves them: the tier's own `collectorHost`, else the top-level
 * one, else the license key's region. Distinct hosts only, in tier order. A
 * `collectorHost` that does not form a valid URL host is returned in `invalid`
 * instead of throwing, so one typo cannot abort the whole diagnostics run.
 */
export function nrEventsHosts(config: Readonly<McpServerConfig>): {
  readonly hosts: readonly string[];
  readonly invalid: readonly string[];
} {
  const hosts = new Set<string>();
  const invalid = new Set<string>();
  for (const tier of config.tiers) {
    if (tier.destination.type !== 'nr') continue;
    const collectorHost = effectiveCollectorHost(tier.destination, config.collectorHost);
    const region = resolveRegion(tier.destination.licenseKey, collectorHost);
    try {
      hosts.add(new URL(getEventsApiUrl(region, collectorHost)).host);
    } catch {
      invalid.add(collectorHost ?? '');
    }
  }
  return { hosts: [...hosts], invalid: [...invalid] };
}

type HostProbe =
  | { readonly host: string; readonly outcome: 'reachable' }
  | { readonly host: string; readonly outcome: 'rejected'; readonly status: number }
  | { readonly host: string; readonly outcome: 'timeout' | 'unreachable' };

async function probeHost(host: string): Promise<HostProbe> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://${host}`, {
      method: 'HEAD',
      signal: controller.signal,
    });
    // 401/403 indicate the endpoint is reachable but rejected the credentials.
    // Other 4xx (404, 405, etc.) just mean the HEAD / path has no handler —
    // the endpoint is reachable and a 404 here is unrelated to the licenseKey.
    if (response.status === 401 || response.status === 403) {
      return { host, outcome: 'rejected', status: response.status };
    }
    return { host, outcome: 'reachable' };
  } catch (err) {
    return {
      host,
      outcome: err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'unreachable',
    };
  } finally {
    clearTimeout(timeout);
  }
}

function describeProbe(probe: HostProbe): string {
  switch (probe.outcome) {
    case 'reachable':
      return `${probe.host} reachable`;
    case 'rejected':
      return `${probe.host} replied with HTTP ${probe.status} — endpoint is reachable but rejected the request`;
    case 'timeout':
      return `Request to ${probe.host} timed out after 5 s — endpoint may be reachable but slow`;
    case 'unreachable':
      return `Could not reach ${probe.host}`;
  }
}

async function checkNrReachable(
  skipReason: string | null,
  loaded: LoadedConfig,
  secretsResolved: boolean,
): Promise<DiagnosticCheck> {
  if (skipReason !== null) {
    return { check: 'NR reachable', status: 'skip', detail: skipReason };
  }
  // Without the resolved config there is no way to know which host Preflight
  // sends to, and probing the default one could report a host it never uses.
  if (!loaded.ok) {
    return {
      check: 'NR reachable',
      status: 'skip',
      detail: 'Skipped (config could not be resolved — see Telemetry mode)',
    };
  }
  const { hosts, invalid } = nrEventsHosts(loaded.config);
  if (invalid.length > 0) {
    return {
      check: 'NR reachable',
      status: 'fail',
      // A value like user:secret@host:99999 carries a login; print only what follows the last @.
      detail: invalid
        .map((value) => `collectorHost "${value.replace(/^.*@/, '')}" is not a valid host`)
        .join('; '),
      fix: 'Set collectorHost to a hostname such as collector.example.com, or to us, eu, gov, jp or staging.',
    };
  }
  if (hosts.length === 0) {
    if (!secretsResolved) {
      return {
        check: 'NR reachable',
        status: 'skip',
        detail:
          'Skipped (license key comes from a helper, which the dashboard does not run; use preflight doctor)',
      };
    }
    return {
      check: 'NR reachable',
      status: 'skip',
      detail: 'Skipped (no New Relic destination configured)',
    };
  }

  const probes = await Promise.all(hosts.map(probeHost));
  const detail = probes.map(describeProbe).join('; ');
  if (probes.some((p) => p.outcome === 'timeout' || p.outcome === 'unreachable')) {
    const timedOut = probes.some((p) => p.outcome === 'timeout');
    return {
      check: 'NR reachable',
      status: 'fail',
      detail,
      fix: timedOut
        ? 'Check for a slow proxy or firewall blocking HTTPS.'
        : 'Check network connectivity and that licenseKey is valid.',
    };
  }
  if (probes.some((p) => p.outcome === 'rejected')) {
    return {
      check: 'NR reachable',
      status: 'warn',
      detail,
      fix: 'Verify that licenseKey is correct and has Ingest permissions.',
    };
  }
  return { check: 'NR reachable', status: 'ok', detail };
}

function checkLocalInstances(storagePath: string): DiagnosticCheck {
  try {
    const store = new LocalStore(storagePath);
    const owner = store.getLiveLocalDashboardProcess();
    const instances = store.listLocalInstances().filter((i) => i.alive);
    const orphans = instances.filter((i) => i.pid !== owner?.pid);

    if (orphans.length === 0) {
      return {
        check: 'Local instances',
        status: 'ok',
        detail:
          instances.length === 0
            ? 'No --local processes running'
            : `${instances.length} --local process(es) running, all accounted for`,
      };
    }
    return {
      check: 'Local instances',
      status: 'warn',
      detail: `${orphans.length} idle --local process(es) running (PID${
        orphans.length > 1 ? 's' : ''
      }: ${orphans.map((o) => o.pid).join(', ')})`,
      fix: 'preflight local --clean',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      check: 'Local instances',
      status: 'warn',
      detail: `Could not check local instances: ${message}`,
    };
  }
}

function checkNodeVersionDiagnostic(): DiagnosticCheck {
  const error = checkNodeVersion();
  if (error !== null) {
    return {
      check: 'Node version',
      status: 'fail',
      detail: `Running Node.js ${process.version}, but preflight requires v${MIN_SUPPORTED_NODE_MAJOR}+.`,
      fix: `Install/select Node v${MIN_SUPPORTED_NODE_MAJOR}+ (e.g. via nvm), then re-run preflight setup.`,
    };
  }
  return {
    check: 'Node version',
    status: 'ok',
    detail: `Running Node.js ${process.version} (requires v${MIN_SUPPORTED_NODE_MAJOR}+)`,
  };
}

async function checkPreflightVersion(): Promise<DiagnosticCheck> {
  const latest = await fetchLatestNpmVersion();
  if (latest === null) {
    return {
      check: 'Preflight version',
      status: 'skip',
      detail:
        'Could not reach the npm registry to check for updates (offline, or npm unreachable).',
    };
  }
  if (isNewerVersion(latest, VERSION)) {
    return {
      check: 'Preflight version',
      status: 'warn',
      detail: `Update available: v${VERSION} installed, v${latest} on npm.`,
      fix: 'npm install -g @newrelic/preflight@latest',
    };
  }
  return { check: 'Preflight version', status: 'ok', detail: `v${VERSION} is the latest version.` };
}

/** Shows "not set" and the commands to choose, until the install has an answer. */
function checkUsageReports(loaded: LoadedConfig, storagePath: string): DiagnosticCheck {
  const config = loaded.ok ? loaded.config : null;
  const r = resolveUsageReports({
    highSecurity: config?.highSecurity ?? false,
    configValue: config?.usageReports,
    consent: readConsent(usageReportsDir(storagePath)),
  });
  const ignored = ignoredTurnOn(config?.usageReports);
  const ignoredNote = ignored ? `Ignored ${ignored}. ${IGNORED_TURN_ON_NOTE}` : null;
  if (r.reason === 'unasked') {
    const choose = `Run \`preflight usage-reports enable\` or \`preflight usage-reports disable\` to choose; \`${SHOW_COMMAND}\` prints what is sent.`;
    return {
      check: 'Usage reports',
      status: 'warn',
      detail: describeReason(r),
      fix: ignoredNote ? `${ignoredNote} ${choose}` : choose,
    };
  }
  const detail = r.enabled
    ? `${describeReason(r)}; \`${SHOW_COMMAND}\` prints what is sent`
    : describeReason(r);
  if (ignoredNote) return { check: 'Usage reports', status: 'warn', detail, fix: ignoredNote };
  return { check: 'Usage reports', status: 'ok', detail };
}

export async function runDiagnostics(opts?: {
  configPath?: string;
  storagePath?: string;
  platform?: string;
  /** Run the `*Command` secret helpers. Defaults to true; the dashboard route passes false. */
  resolveSecrets?: boolean;
}): Promise<DiagnosticCheck[]> {
  const configPath = opts?.configPath ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
  const { check: configCheck, context } = checkConfigValid(configPath, opts?.storagePath);
  const loaded = loadConfigForDiagnostics(configPath, opts?.resolveSecrets ?? true);
  const modeCheck = checkTelemetryMode(loaded, context.fileMode);
  const companionModeCheck = checkCompanionMode(
    context.fileCompanionMode,
    context.storagePath,
    loaded,
  );

  const settingsPaths: string[] = [detectSettingsPath('user')];
  if (isWsl()) {
    const winHome = resolveWindowsHome();
    if (winHome) settingsPaths.push(detectSettingsPath('user', winHome));
  }

  const platformSupportCheck = checkPlatformSupport(opts?.platform);

  return [
    configCheck,
    modeCheck,
    ...(platformSupportCheck ? [platformSupportCheck] : []),
    checkSecretSources(loaded),
    companionModeCheck,
    checkUnpricedModels(context.storagePath),
    checkNodeVersionDiagnostic(),
    ...checkDaemon(),
    checkUpdateSchedule(),
    checkHooksWired(settingsPaths, opts?.platform),
    checkHookNodePath(settingsPaths, opts?.platform),
    checkMcpRegistration(opts?.platform),
    checkStorageWritable(context.storagePath),
    checkLocalInstances(context.storagePath),
    checkUsageReports(loaded, context.storagePath),
    await checkPreflightVersion(),
    await checkNrReachable(context.nrSkipReason, loaded, opts?.resolveSecrets ?? true),
  ];
}
