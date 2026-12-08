import {
  mkdirSync,
  readFileSync,
  existsSync,
  copyFileSync,
  chmodSync,
  realpathSync,
} from 'node:fs';
import { resolve, dirname } from 'node:path';
import { cancel, intro, note, outro } from '@clack/prompts';
import { z } from 'zod';

import {
  normalizeDeveloperName,
  ConfigFileSchema,
  DEFAULT_STORAGE_PATH,
  RETENTION_PRESETS,
  isRetentionPolicy,
  parseEnvBool,
} from '../config.js';
import type { Mode, RetentionPolicy } from '../config.js';
import { migrateStoragePath } from './migrate.js';
import { runInstallCli, verifyBinaryOnPath } from './cli.js';
import { detectUpdateSupport, findRepoRoot, upgradeCommandFor } from './update-support.js';
import { writeJsonFile } from './json-utils.js';
import { DEFAULT_TIER_NAME } from '../transport/tier-types.js';
import { addWizardTier, askForTier } from './wizard-tier.js';
import { openUrl } from './open-url.js';
import { askUsageReportsInWizard } from '../usage-reports/wizard.js';
import {
  createWizardPrompts,
  printOnRail,
  WizardCancelled,
  type WizardPrompts,
} from './wizard-prompts.js';
import { installSchedule, installDashboardDaemon, resolveBinaryPath } from './schedule.js';
import { isWsl, resolveWindowsHome } from './platform.js';
import { validateLicenseKey, validateApiKey } from './key-validator.js';
import { isKeychainSupported, storeInKeychain } from './keychain.js';
import type { KeychainField } from './keychain.js';
import { resolveSecretCommand } from '../secret-command.js';
import { getDashboardAddress, waitForHealthyDashboard } from './dashboard-health.js';
import {
  REGIONS,
  getRegion,
  suggestRegionFromLicenseKey,
  detectRegionFromLicenseKeyStrict,
} from './regions.js';

const CONFIG_PATH = resolve(DEFAULT_STORAGE_PATH, 'config.json');
const ALERT_RULES_DEST = resolve(DEFAULT_STORAGE_PATH, 'alerts', 'rules.json');

interface WizardLogger {
  warn(msg: string, meta?: object): void;
  info(msg: string, meta?: object): void;
}

function defaultStarterRulesSource(): string {
  const root = findRepoRoot();
  if (root !== null) return resolve(root, 'examples', 'local-alert-rules.json');
  // findRepoRoot() failed — fall back to walking two directories up from the
  // real entry-point path. Resolve symlinks first so a globally-installed binary
  // (e.g. /usr/local/bin/preflight → .../node_modules/preflight/dist/index.js)
  // correctly walks up to the package root rather than /usr/local/bin.
  let entryPoint: string;
  try {
    entryPoint = realpathSync(process.argv[1] ?? process.cwd());
  } catch {
    entryPoint = process.argv[1] ?? process.cwd();
  }
  return resolve(dirname(entryPoint), '..', '..', 'examples', 'local-alert-rules.json');
}

export interface CopyStarterAlertRulesOptions {
  /** Path to the source examples/local-alert-rules.json. */
  readonly sourcePath: string;
  /** Destination path (default: ~/.newrelic-preflight/alerts/rules.json). */
  readonly destPath: string;
  /** Optional logger; otherwise no-op. */
  readonly logger?: WizardLogger;
}

export interface CopyStarterAlertRulesResult {
  readonly copied: boolean;
  readonly reason?: string;
}

/**
 * Copy the bundled starter alert rules into the destination path. Idempotent:
 * if the destination already exists, the function leaves it alone (so a
 * user-edited rules file is never clobbered by a re-run of `setup`). The
 * destination directory is created with `0o700` if missing; the file is
 * written with `0o600`.
 */
export function copyStarterAlertRules(
  opts: CopyStarterAlertRulesOptions,
): CopyStarterAlertRulesResult {
  const { sourcePath, destPath, logger } = opts;
  if (existsSync(destPath)) {
    logger?.info('alerts: rules file already exists; skipping copy', {
      destPath,
    });
    return { copied: false, reason: 'exists' };
  }
  if (!existsSync(sourcePath)) {
    logger?.warn('alerts: starter rules source not found', { sourcePath });
    return { copied: false, reason: 'source-missing' };
  }
  try {
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
    copyFileSync(sourcePath, destPath);
    // copyFileSync preserves permissions from source; force 0o600 so the
    // destination is locked-down regardless of what the source file had.
    try {
      chmodSync(destPath, 0o600);
    } catch {
      // Non-fatal — Windows may not honour chmod, etc.
    }
    logger?.info('alerts: copied starter rules', { sourcePath, destPath });
    return { copied: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger?.warn('alerts: copy failed', { sourcePath, destPath, error });
    return { copied: false, reason: error };
  }
}

const print = printOnRail;

function offerKeychain(ask: WizardPrompts, label: string): Promise<boolean> {
  return ask.confirm({
    message: `Store the ${label} in the macOS Keychain instead of config.json? Preflight reads it back at startup`,
    initialValue: false,
  });
}

// Falls back to a plaintext value (the caller keeps it) when the Keychain write fails.
function storeOrWarn(field: KeychainField, secret: string, label: string): string[] | null {
  try {
    const argv = storeInKeychain(field, secret);
    print(`  ✓ ${label} stored in the macOS Keychain`);
    return argv;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    print(
      `  ⚠ Could not store the ${label} in the Keychain (${reason}). It will be written to config.json instead.`,
    );
    return null;
  }
}

function loadExisting(): Partial<z.infer<typeof ConfigFileSchema>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  } catch {
    return {};
  }
  // Validate via the same schema loadMcpConfig uses, then keep ONLY recognized
  // top-level keys. The schema is `.passthrough()` so safeParse won't strip
  // unknown keys for us; the explicit filter below makes sure the wizard's
  // later spread (`...existing` in buildConfig) doesn't perpetuate stale keys
  // back into the rewritten config file.
  const validation = ConfigFileSchema.safeParse(parsed);
  const knownKeys = new Set(Object.keys(ConfigFileSchema.shape));
  if (!validation.success) {
    // Recognized-key value is malformed (e.g. accountId is a number, not a
    // string). Log a warning and fall back to defaults — the wizard will
    // re-prompt for those fields rather than pre-fill bad data.
    const issues = validation.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    process.stderr.write(
      `[setup-wizard] Existing config has invalid values; ignoring: ${issues}\n`,
    );
    return {};
  }
  // Strip unknown keys from the validated object so they don't get spread
  // back into the rewritten config.
  const filtered: Partial<z.infer<typeof ConfigFileSchema>> = {};
  for (const [key, value] of Object.entries(validation.data)) {
    if (knownKeys.has(key)) {
      (filtered as Record<string, unknown>)[key] = value;
    }
  }
  return filtered;
}

export type WizardMode = Mode;

type RawTier = Record<string, unknown> & { destination: Record<string, unknown> };

/** The `default` tier that `mergeTier` writes out from the flat key. */
function isDefaultNrTier(tier: unknown): tier is RawTier {
  if (typeof tier !== 'object' || tier === null) return false;
  const { name, destination } = tier as Record<string, unknown>;
  return (
    name === DEFAULT_TIER_NAME &&
    typeof destination === 'object' &&
    destination !== null &&
    (destination as Record<string, unknown>).type === 'nr'
  );
}

/**
 * The flat key is the `default` tier's own copy, so a key the wizard just wrote
 * has to reach that copy too or the tier keeps sending with the old account.
 */
function withCurrentKey(
  tier: RawTier,
  inputs: { accountId: string; licenseKey: string; licenseKeyCommand?: readonly string[] | null },
): RawTier {
  const destination: Record<string, unknown> = { ...tier.destination };
  if (inputs.licenseKeyCommand) {
    destination.licenseKeyCommand = [...inputs.licenseKeyCommand];
    delete destination.licenseKey;
  } else {
    destination.licenseKey = inputs.licenseKey;
    delete destination.licenseKeyCommand;
  }
  if (inputs.accountId) destination.accountId = inputs.accountId;
  return { ...tier, destination };
}

export function buildConfig(
  existing: Partial<z.infer<typeof ConfigFileSchema>>,
  inputs: {
    accountId: string;
    licenseKey: string;
    developer: string;
    teamId: string | null;
    projectId: string | null;
    repoUrlEnabled: boolean;
    sessionBudgetUsd: number | null;
    mode?: WizardMode;
    dashboardPort?: number | null;
    nrApiKey?: string | null;
    collectorHost?: string | null;
    /** Written instead of the plaintext `licenseKey`, which is then dropped from the file. */
    licenseKeyCommand?: readonly string[] | null;
    /** Written instead of the plaintext `nrApiKey`, which is then dropped from the file. */
    nrApiKeyCommand?: readonly string[] | null;
    /** Left untouched in the file when undefined. An explicit `retainSessionsDays` still outranks it at load. */
    retentionPolicy?: RetentionPolicy;
    /** True when the user picked `retentionPolicy` this run (flag or typed). Drops a file-level `retainSessionsDays`, which would otherwise outrank the new preset. */
    retentionChosen?: boolean;
  },
): Partial<z.infer<typeof ConfigFileSchema>> {
  const mode = inputs.mode ?? 'cloud';
  const includeNrCreds = mode !== 'local';
  const config: Partial<z.infer<typeof ConfigFileSchema>> = {
    ...existing,
    mode,
    ...(includeNrCreds ? { licenseKey: inputs.licenseKey } : {}),
    ...(includeNrCreds && inputs.accountId ? { accountId: inputs.accountId } : {}),
    developer: inputs.developer,
    ...(inputs.teamId ? { teamId: inputs.teamId } : {}),
    ...(inputs.projectId ? { projectId: inputs.projectId } : {}),
    repoUrlEnabled: inputs.repoUrlEnabled,
    ...(inputs.sessionBudgetUsd !== null ? { sessionBudgetUsd: inputs.sessionBudgetUsd } : {}),
    ...(inputs.dashboardPort != null
      ? { dashboard: { port: inputs.dashboardPort, host: '127.0.0.1', openOnStart: false } }
      : {}),
    ...(inputs.nrApiKey ? { nrApiKey: inputs.nrApiKey } : {}),
    ...(inputs.collectorHost ? { collectorHost: inputs.collectorHost } : {}),
    ...(inputs.retentionPolicy ? { retentionPolicy: inputs.retentionPolicy } : {}),
  };
  // The command always outranks the file value at load, so exactly one of the
  // pair is written: a new plaintext key replaces a stale command, and a
  // command replaces any plaintext key.
  if (includeNrCreds) {
    if (inputs.licenseKeyCommand) {
      config.licenseKeyCommand = [...inputs.licenseKeyCommand];
      delete config.licenseKey;
    } else {
      delete config.licenseKeyCommand;
    }
  }
  // Tiers fan out the cloud export, so local mode cannot carry them: config load
  // refuses a `tiers` array under mode 'local'.
  if (!includeNrCreds) {
    delete config.tiers;
  } else if (Array.isArray(config.tiers)) {
    config.tiers = config.tiers.map((tier) =>
      isDefaultNrTier(tier) ? withCurrentKey(tier, inputs) : tier,
    );
  }
  if (inputs.nrApiKeyCommand) {
    config.nrApiKeyCommand = [...inputs.nrApiKeyCommand];
    delete config.nrApiKey;
  } else if (inputs.nrApiKey) {
    delete config.nrApiKeyCommand;
  }
  if (inputs.retentionChosen) {
    delete config.retainSessionsDays;
  }
  return config;
}

const ACCOUNT_ID_PATTERN = /^\d{1,12}$/;

function isPositiveNumber(v: string): boolean {
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0;
}

function isPort(v: string): boolean {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 && n < 65536;
}

// One-line rationale per preset, shown in the retention prompt. Kept beside the
// prompt rather than in RETENTION_PRESETS so that table stays a plain day map.
const RETENTION_RATIONALE: Record<RetentionPolicy, string> = {
  default: 'balanced default for personal coaching history',
  'gdpr-minimisation': 'data minimisation principle under GDPR Article 5(1)(e)',
  'soc2-audit': '1-year audit log retention common in SOC 2 engagements',
  'hipaa-audit': 'HIPAA audit log requirement (6 years)',
  minimal: 'for teams with strict data residency constraints',
};

function parseRetentionAnswer(raw: string): RetentionPolicy | null {
  const name = raw.trim().toLowerCase();
  return isRetentionPolicy(name) ? name : null;
}

export async function runSetupWizard(
  opts: { staging?: boolean; retention?: RetentionPolicy } = {},
): Promise<void> {
  migrateStoragePath(true);
  // Each question opens and closes its own reader on stdin, so nothing is
  // left attached if runInstallCli exits the process partway through.
  const ask = createWizardPrompts();

  try {
    intro('Preflight setup');
    print('This wizard will configure observability for your AI coding assistant.');
    print('Press Ctrl+C at any time to cancel.');

    const existing = loadExisting();

    // Step 0: Mode
    const existingMode =
      typeof existing.mode === 'string' &&
      (existing.mode === 'cloud' || existing.mode === 'local' || existing.mode === 'both')
        ? (existing.mode as WizardMode)
        : 'local';
    const mode = await ask.select<WizardMode>({
      message: 'Which mode?',
      options: [
        { value: 'cloud', label: 'cloud', hint: 'ship telemetry to New Relic' },
        {
          value: 'local',
          label: 'local',
          hint: 'keep all data on this machine, run a local dashboard',
        },
        { value: 'both', label: 'both', hint: 'ship to New Relic and run the local dashboard' },
      ],
      initialValue: existingMode,
    });

    // Step 1+2: NR credentials (skip in local mode)
    let accountId = '';
    let licenseKey = '';
    let collectorHost: string | null = null;
    let nrApiKey: string | null = null;
    let licenseKeyCommand: readonly string[] | null = null;
    let keychainLicenseKey = false;
    let keychainNrApiKey = false;
    let nrApiKeyCommand: readonly string[] | null = null;
    let validatedEmail: string | null = null;
    if (mode !== 'local') {
      const envAccountId = process.env.NEW_RELIC_ACCOUNT_ID?.trim() ?? '';
      const existingAccountId = typeof existing.accountId === 'string' ? existing.accountId : '';
      const defaultAccountId = existingAccountId || envAccountId;
      const accountIdHint = existingAccountId
        ? existingAccountId
        : envAccountId
          ? '$NEW_RELIC_ACCOUNT_ID'
          : '';
      // Optional: only dashboards, alerts and team summaries need it.
      accountId = await ask.text({
        message: accountIdHint
          ? 'Account ID — your NR account number, found in the NR One URL'
          : 'Account ID — optional, only needed for dashboards, alerts and team summaries',
        placeholder: accountIdHint || 'press Enter to skip',
        defaultValue: defaultAccountId,
        validate: (v) =>
          v === '' || ACCOUNT_ID_PATTERN.test(v) ? undefined : 'Must be 1–12 digits.',
      });
      // A default from $NEW_RELIC_ACCOUNT_ID skips the validation above.
      if (accountId && !ACCOUNT_ID_PATTERN.test(accountId)) {
        const src =
          accountId === envAccountId && !existingAccountId
            ? ' (value from $NEW_RELIC_ACCOUNT_ID)'
            : '';
        console.error(`Invalid account ID: "${accountId}". Must be 1–12 digits.${src}`);
        process.exit(1);
      }

      const envLicenseKey = process.env.NEW_RELIC_LICENSE_KEY?.trim() ?? '';
      const existingKey = typeof existing.licenseKey === 'string' ? existing.licenseKey : '';
      const defaultKey = existingKey || envLicenseKey;
      const existingKeyCommand = existing.licenseKeyCommand ?? null;
      const keyHint = existingKey
        ? '(already set)'
        : existingKeyCommand
          ? '(set by licenseKeyCommand)'
          : envLicenseKey
            ? '$NEW_RELIC_LICENSE_KEY'
            : 'required';
      licenseKey = await ask.password({
        message: `License key — authenticates telemetry ingest to your NR account (${keyHint === 'required' ? 'required' : `${keyHint}; press Enter to keep it`})`,
        validate: (v) =>
          v === '' && !defaultKey && !existingKeyCommand ? 'A license key is required.' : undefined,
      });
      if (!licenseKey && existingKeyCommand) {
        try {
          licenseKey = resolveSecretCommand('licenseKey', existingKeyCommand);
          licenseKeyCommand = existingKeyCommand;
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }
      if (!licenseKey) licenseKey = defaultKey;
      if (!licenseKey) {
        console.error('License key is required. Set NEW_RELIC_LICENSE_KEY or enter a value above.');
        process.exit(1);
      }
      if (!licenseKeyCommand && isKeychainSupported()) {
        keychainLicenseKey = await offerKeychain(ask, 'license key');
      }

      // Step 2b: Environment / region. --staging pre-selects the region and
      // skips this question entirely. Staging is offered in the menu only as
      // "keep" for a config an earlier --staging run wrote, so Enter keeps it.
      const existingCollectorHost =
        typeof existing.collectorHost === 'string' ? existing.collectorHost : null;
      const autoEnv = suggestRegionFromLicenseKey(licenseKey);
      const defaultEnv = existingCollectorHost ?? autoEnv;
      let resolvedEnv: string;
      if (opts.staging) {
        resolvedEnv = 'staging';
        print('Environment: Staging (--staging flag)');
      } else {
        const keep =
          existingCollectorHost !== null && !REGIONS.some((r) => r.key === existingCollectorHost)
            ? existingCollectorHost
            : null;
        resolvedEnv = await ask.select({
          message: 'Which environment?',
          options: [
            ...(keep ? [{ value: keep, label: `Keep ${keep}`, hint: 'from your config' }] : []),
            ...REGIONS.map((r) => ({ value: r.key, label: r.menuLabel, hint: r.displayHost })),
          ],
          initialValue: keep ?? (REGIONS.some((r) => r.key === defaultEnv) ? defaultEnv : 'us'),
        });
      }
      collectorHost = resolvedEnv === 'us' ? null : resolvedEnv;

      // Warn if license key prefix contradicts selected environment.
      const keyRegion = detectRegionFromLicenseKeyStrict(licenseKey);
      if (keyRegion && keyRegion !== resolvedEnv) {
        print(
          `  ⚠ Your license key looks like a ${keyRegion.toUpperCase()} key but you selected ${resolvedEnv.toUpperCase()}. Verify this is intentional.`,
        );
      }

      // Step 2c: NR API key (optional)
      const envApiKey = process.env.NEW_RELIC_API_KEY?.trim() ?? '';
      const existingApiKey = typeof existing.nrApiKey === 'string' ? existing.nrApiKey : null;
      const defaultApiKey = existingApiKey ?? (envApiKey || null);
      const existingApiKeyCommand = existing.nrApiKeyCommand ?? null;
      const apiKeyHint = existingApiKeyCommand
        ? '(set by nrApiKeyCommand)'
        : existingApiKey
          ? '(already set)'
          : envApiKey
            ? '$NEW_RELIC_API_KEY'
            : 'optional';
      const apiKeyRaw = await ask.password({
        message: `API key (NRAK-...) — for team queries and deploying dashboards and alerts (${apiKeyHint === 'optional' ? 'optional' : `${apiKeyHint}; press Enter to keep it`})`,
      });
      if (apiKeyRaw) {
        nrApiKey = apiKeyRaw;
      } else if (existingApiKeyCommand) {
        nrApiKeyCommand = existingApiKeyCommand;
        try {
          nrApiKey = resolveSecretCommand('nrApiKey', existingApiKeyCommand);
        } catch (err) {
          print(
            `  ⚠ ${err instanceof Error ? err.message : String(err)} — keeping nrApiKeyCommand without validating it`,
          );
        }
      } else if (defaultApiKey) {
        nrApiKey = defaultApiKey;
      }
      if (nrApiKey && !nrApiKeyCommand && isKeychainSupported()) {
        keychainNrApiKey = await offerKeychain(ask, 'API key');
      }

      // Step 2d: Validate credentials
      print('\nValidating credentials...');
      const licenseResult = await validateLicenseKey({ licenseKey, collectorHost });
      if (licenseResult.valid) {
        print('  ✓ License key: OK');
      } else if (licenseResult.reason === 'unauthorized') {
        print('  ✗ License key: unauthorized — double-check your key and environment selection');
      } else if (licenseResult.reason === 'timeout' || licenseResult.reason === 'network') {
        print(
          `  ⚠ License key: could not reach NR ingest API (${licenseResult.detail ?? licenseResult.reason}) — check your network`,
        );
      } else {
        print(
          `  ⚠ License key: unexpected response (${licenseResult.detail ?? 'unknown'}) — proceeding anyway`,
        );
      }

      if (nrApiKey) {
        const apiResult = await validateApiKey({ nrApiKey, collectorHost });
        if (apiResult.valid) {
          validatedEmail = apiResult.detail ?? null;
          const who = validatedEmail ? ` (${validatedEmail})` : '';
          print(`  ✓ API key: OK${who}`);
        } else if (apiResult.reason === 'unauthorized') {
          print('  ✗ API key: unauthorized — double-check your NRAK key');
        } else if (apiResult.reason === 'timeout' || apiResult.reason === 'network') {
          print(
            `  ⚠ API key: could not reach NerdGraph (${apiResult.detail ?? apiResult.reason}) — check your network`,
          );
        } else {
          print(
            `  ⚠ API key: unexpected response (${apiResult.detail ?? 'unknown'}) — proceeding anyway`,
          );
        }
      }

      print(
        '\n  ℹ  Telemetry note: this server sends events and metrics to your NR account — ingest costs',
      );
      print(
        '     apply on paid plans. Monitor usage via NR One → Data Management → Data Ingestion.',
      );
    }

    // Step 3: Developer name — prefer existing config, then email local-part, then $USER
    const emailLocalPart = validatedEmail ? (validatedEmail.split('@')[0] ?? '') : '';
    const defaultDeveloper =
      typeof existing.developer === 'string'
        ? existing.developer
        : normalizeDeveloperName(emailLocalPart || process.env.USER || process.env.USERNAME || '');
    const rawInput = await ask.text({
      message: 'Developer name — stamped on every event so you can filter your own data',
      placeholder: defaultDeveloper,
      defaultValue: defaultDeveloper,
    });
    const developer = normalizeDeveloperName(rawInput);
    if (developer !== rawInput) {
      print(`  → Normalized to: ${developer}`);
    }

    // Step 4: Optional fields
    print('Optional fields (press Enter to skip any)');
    const existingTeamId = typeof existing.teamId === 'string' ? existing.teamId : null;
    const teamIdAnswer = await ask.text({
      message: `Team label — a slug you define, e.g. "platform-eng"${mode === 'local' ? '' : ' (not your NR account ID)'} used for recording metrics`,
      placeholder: existingTeamId ?? 'optional',
    });
    const teamId = teamIdAnswer || existingTeamId;

    const existingProjectId = typeof existing.projectId === 'string' ? existing.projectId : null;
    const projectIdAnswer = await ask.text({
      message: 'Project ID — labels all events by project for per-project filtering',
      placeholder: existingProjectId ?? 'optional, auto-detected from git',
    });
    const projectId = projectIdAnswer || existingProjectId;

    const existingRepoUrlEnabled =
      typeof existing.repoUrlEnabled === 'boolean' ? existing.repoUrlEnabled : true;
    const repoUrlEnabled = await ask.confirm({
      message:
        'Send the full repo URL (repo_url)? It is more sensitive than Project ID, and may reveal an internal git host',
      initialValue: existingRepoUrlEnabled,
    });

    // Step 5: Budget caps
    const existingBudget =
      typeof existing.sessionBudgetUsd === 'number' ? String(existing.sessionBudgetUsd) : null;
    const sessionBudgetStr = await ask.text({
      message:
        'Session budget USD — triggers a warning event when AI spend exceeds this per session',
      placeholder: existingBudget ?? 'no limit',
      defaultValue: existingBudget ?? '',
      validate: (v) => (v === '' || isPositiveNumber(v) ? undefined : 'Must be a positive number.'),
    });
    let sessionBudgetUsd: number | null = null;
    if (sessionBudgetStr) {
      const parsed = parseFloat(sessionBudgetStr);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid session budget "${sessionBudgetStr}": must be a positive number.`);
        process.exit(1);
      }
      sessionBudgetUsd = parsed;
    }

    // Step 5a: Retention preset. --retention pre-selects and skips the question.
    // A preset picked here (flag or typed) is the newer choice, so it replaces a
    // retainSessionsDays already in the file, which would otherwise outrank it.
    // Enter keeps the file as it is. Enter with no valid existing preset writes
    // nothing, so a config that never chose one stays without the key.
    const existingRetention: RetentionPolicy | undefined =
      parseRetentionAnswer(existing.retentionPolicy ?? '') ?? undefined;
    let retentionPolicy: RetentionPolicy | undefined;
    let retentionChosen = false;
    if (opts.retention) {
      retentionPolicy = opts.retention;
      retentionChosen = true;
      print(`Retention: ${retentionPolicy} (--retention flag)`);
    } else {
      print('\nRetention — how long local session, weekly summary and ledger files are kept:');
      const nameWidth = Math.max(...Object.keys(RETENTION_PRESETS).map((n) => n.length));
      for (const name of Object.keys(RETENTION_PRESETS) as RetentionPolicy[]) {
        print(
          `  ${name.padEnd(nameWidth)}  ${RETENTION_PRESETS[name]} days — ${RETENTION_RATIONALE[name]}`,
        );
      }
      const retentionRaw = await ask.text({
        message: 'Retention policy',
        placeholder: existingRetention ?? 'default',
      });
      const answered = retentionRaw === '' ? null : parseRetentionAnswer(retentionRaw);
      retentionPolicy = answered ?? existingRetention;
      retentionChosen = answered !== null;
      if (retentionRaw !== '' && answered === null) {
        print(
          `  ⚠ Unknown retention policy "${retentionRaw}" — ${retentionPolicy ? `keeping ${retentionPolicy}` : 'leaving it unset'}`,
        );
      }
    }
    if (existing.retentionPolicy !== undefined && existingRetention === undefined) {
      print(
        `  ⚠ config.json has an unrecognised retentionPolicy (${JSON.stringify(existing.retentionPolicy)})${retentionPolicy ? '' : ' — left unchanged'}. Valid names: ${Object.keys(RETENTION_PRESETS).join(', ')}`,
      );
    }
    if (existing.retainSessionsDays !== undefined) {
      const explicit =
        existing.retainSessionsDays === null
          ? 'disabled (null)'
          : `${existing.retainSessionsDays} days`;
      if (retentionChosen && retentionPolicy) {
        print(
          `  ℹ Removed retainSessionsDays (${explicit}) from config.json, so the ${retentionPolicy} preset sets retention.`,
        );
      } else {
        print(
          `  ℹ config.json already sets retainSessionsDays (${explicit}). It is unchanged and takes precedence over any retentionPolicy.`,
        );
      }
    }

    // Step 5b: Dashboard port (local/both only)
    let dashboardPort: number | null = null;
    if (mode === 'local' || mode === 'both') {
      const existingDashboard =
        existing.dashboard && typeof existing.dashboard === 'object'
          ? (existing.dashboard as { port?: number })
          : null;
      const defaultPort = existingDashboard?.port ?? 7777;
      const portStr = await ask.text({
        message: 'Dashboard port — where you open the local dashboard in your browser',
        placeholder: String(defaultPort),
        validate: (v) => (v === '' || isPort(v) ? undefined : 'Must be 1–65535.'),
      });
      if (portStr) {
        const parsed = parseInt(portStr, 10);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 65536) {
          console.error(`Invalid port "${portStr}": must be 1–65535.`);
          process.exit(1);
        }
        dashboardPort = parsed;
      } else {
        dashboardPort = defaultPort;
      }
    }

    // Write config. Strip platformTarget before spreading — only the install subcommand
    // (runInstallCli) should own this field. Preserving a stale value here would silently
    // drive the next bare install toward the wrong platform if the user declines hooks.
    const { platformTarget: _platformTarget, ...existingForWizard } = existing;
    if (keychainLicenseKey) {
      licenseKeyCommand = storeOrWarn('licenseKey', licenseKey, 'license key');
    }
    if (keychainNrApiKey && nrApiKey) {
      nrApiKeyCommand = storeOrWarn('nrApiKey', nrApiKey, 'API key');
    }
    const config = buildConfig(existingForWizard, {
      accountId,
      licenseKey,
      developer,
      teamId,
      projectId,
      repoUrlEnabled,
      sessionBudgetUsd,
      mode,
      dashboardPort,
      nrApiKey,
      collectorHost,
      licenseKeyCommand,
      nrApiKeyCommand,
      retentionPolicy,
      retentionChosen,
    });

    if (mode === 'local' && Array.isArray(existing.tiers) && existing.tiers.length > 0) {
      print('  ℹ Removed the tiers from the config: local mode cannot use them.');
    }

    // Step 5.9: One more tier (cloud and both only: tiers under local fail config load).
    let configToWrite: Record<string, unknown> = config;
    if (mode !== 'local') {
      const tierChoice = await askForTier(ask, print, {
        ...(isKeychainSupported() && {
          storeKey: (tierName: string, key: string) => {
            try {
              const argv = storeInKeychain('licenseKey', key, undefined, tierName);
              print(`  ✓ Tier key stored in the macOS Keychain`);
              return argv;
            } catch (err) {
              print(
                `  ⚠ Could not store the tier key in the Keychain (${err instanceof Error ? err.message : String(err)}).`,
              );
              return null;
            }
          },
        }),
      });
      if (tierChoice) {
        try {
          const added = addWizardTier(config, tierChoice);
          configToWrite = added.config;
          if (!added.changed) {
            print(
              `  ℹ A tier named "${String(tierChoice.tier.name)}" already exists. Left as it was.`,
            );
          }
          for (const line of added.notes) print(`  → ${line}`);
        } catch (err) {
          print(
            `  ⚠ Tier not added: ${err instanceof Error ? err.message : String(err)}. Run the wizard again to retry.`,
          );
        }
      }
    }

    writeJsonFile(CONFIG_PATH, configToWrite, DEFAULT_STORAGE_PATH);
    print(`Config written to ${CONFIG_PATH}`);

    // Step 5c: Starter alert rules (local + both modes only).
    // Default-yes prompt; copy is idempotent — re-running the wizard never
    // overwrites a user-edited rules file.
    if (mode === 'local' || mode === 'both') {
      const copyRules = await ask.confirm({
        message: 'Copy starter alert rules to ~/.newrelic-preflight/alerts/rules.json?',
        initialValue: true,
      });
      if (copyRules) {
        const result = copyStarterAlertRules({
          sourcePath: defaultStarterRulesSource(),
          destPath: ALERT_RULES_DEST,
          logger: {
            warn: (msg) => print(`  ! ${msg}`),
            info: (msg) => print(`  → ${msg}`),
          },
        });
        if (result.copied) {
          print(`Starter alert rules copied to ${ALERT_RULES_DEST}`);
        } else if (result.reason === 'exists') {
          print(`Existing rules.json left in place (skipped — file exists).`);
        } else {
          print(`Could not copy starter rules: ${result.reason ?? 'unknown error'}`);
        }
      }
    }

    // Step 6: Hook install
    // Config is already written above; pass no credentials to install so it only
    // wires hooks and MCP without overwriting the config we just wrote.
    const wslEnv = isWsl();
    const installHooks = await ask.confirm({
      message: 'Install Claude Code hooks now?',
      initialValue: true,
    });
    if (installHooks) {
      // In WSL there are two distinct Claude Code setups that need different hook formats:
      //   Windows CC (desktop app on Windows): hooks must use wsl.exe -e, go in Windows paths
      //   Linux CC in WSL (npm install inside WSL): hooks are direct Linux commands, WSL paths
      const installArgs = ['install'];
      let skipInstall = false;
      if (wslEnv) {
        const wslChoice = await ask.select({
          message: 'WSL detected. How is Claude Code installed on this machine?',
          options: [
            {
              value: 'windows',
              label: 'Claude Code for Windows',
              hint: 'the desktop app on Windows',
            },
            { value: 'linux', label: 'Claude Code inside WSL', hint: 'installed with npm' },
          ],
          initialValue: 'linux',
        });
        if (wslChoice === 'windows') {
          // Pre-validate before committing to --windows-cc: handleInstall calls
          // process.exit(1) when windowsHome is null, which skips the wizard's
          // rest of the wizard.
          const windowsHome = resolveWindowsHome();
          if (windowsHome === null) {
            print(
              '  ⚠ Windows home directory could not be resolved (WSL interop may be disabled).',
            );
            print('  Skipping hook installation. Fix WSL interop first, then re-run:');
            print('    preflight install --windows-cc');
            // Skip the install entirely — falling back to --linux-cc would write
            // wsl-linux-cc as the saved platform, silently corrupting the user's
            // Windows CC intent on all future bare installs.
            skipInstall = true;
          } else {
            installArgs.push('--windows-cc');
            print('  → Using Windows Claude Code mode (wsl.exe hooks, Windows paths).');
          }
        } else {
          // Pass --linux-cc explicitly so the installer honours this choice even
          // when a prior Windows CC install would otherwise trigger auto-detection.
          installArgs.push('--linux-cc');
          print('  → Using Linux Claude Code mode (direct hooks, WSL home paths).');
        }
      }
      let hooksInstalled = false;
      if (!skipInstall) {
        print('\nRunning hook installer...');
        try {
          await runInstallCli(installArgs);
          hooksInstalled = true;
        } catch {
          // handleInstall already printed the specific error. Set exit code and continue
          // so daemon, schedule, and dashboard steps still run — they do not depend on
          // hook installation.
          process.exitCode = 1;
        }
        if (hooksInstalled) print('Hooks installed.');

        if (verifyBinaryOnPath()) {
          print('✓ preflight is on your PATH');
        } else {
          print('\n⚠ preflight is not on your PATH.');
          print('  Claude Code hooks will fail with "command not found" until this is resolved.');
          print('  Fix: run `npm link` in the project directory, or install globally:');
          print('    npm install -g @newrelic/preflight');
        }
      }
    }

    // Step 6c: Copilot hook install (GitHub Copilot CLI + VS Code Copilot Chat)
    // Always asked, unconditionally — mirrors the Claude Code hooks question
    // above exactly. Independent of mode, matching that question's own
    // independence from mode: hook-based tool-call capture works the same
    // regardless of where telemetry ships.
    //
    // Unlike the Claude step above, credentials ARE passed here even though
    // config.json already has them — the Copilot CLI's own `copilot mcp add`
    // bakes the literal license key/account ID into Copilot's own MCP
    // config, which is separate from and doesn't read our config.json.
    const installCopilotHooks = await ask.confirm({
      message:
        'Install GitHub Copilot hooks now? Configures both the Copilot CLI and VS Code Copilot Chat',
      initialValue: true,
    });
    if (installCopilotHooks) {
      print('\nRunning Copilot installer...');
      const copilotInstallArgs = ['install', '--copilot'];
      if (mode !== 'local' && licenseKey) {
        copilotInstallArgs.push('--license-key', licenseKey);
        if (accountId) copilotInstallArgs.push('--account-id', accountId);
      }
      try {
        await runInstallCli(copilotInstallArgs);
        print('Copilot hooks installed.');
      } catch {
        // handleCopilotInstall already printed the specific error. Set exit
        // code and continue — daemon, schedule, and dashboard steps do not
        // depend on Copilot hook installation.
        process.exitCode = 1;
      }
    }

    // Step 6b: Always-on background dashboard daemon
    let dashboardRunning = false;
    if ((mode === 'local' || mode === 'both') && process.platform === 'darwin') {
      const binaryPath = resolveBinaryPath();
      // Daemon install is explicitly opt-in (defaults to No) — unlike every other wizard
      // prompt — because it installs a persistent launchd service that survives Claude
      // Code restarts.
      const installDaemon = await ask.confirm({
        message:
          'Install always-on background dashboard? Keeps the local dashboard running even when Claude Code is closed',
        initialValue: false,
      });
      if (installDaemon) {
        if (binaryPath) {
          try {
            // installDashboardDaemon calls launchctl unload before load, so
            // it handles the upgrade case atomically — no need to remove first.
            // Removing before installing would leave the user with no daemon if
            // the install step fails.
            installDashboardDaemon(binaryPath);
            // Verify the daemon actually came up healthy rather than just that
            // `launchctl load` didn't throw — a plist can load successfully while
            // the spawned process immediately crashes. Matches the verification
            // cli.ts's `update` command already does for this same call.
            const address = getDashboardAddress();
            const healthy =
              address === null || (await waitForHealthyDashboard(address.host, address.port, null));
            dashboardRunning = healthy && address !== null;
            if (healthy) {
              print(
                `✓ Background dashboard daemon installed — dashboard will be available at http://127.0.0.1:${dashboardPort ?? 7777} after login.`,
              );
            } else {
              print(
                '⚠ Background dashboard daemon installed but could not be verified as healthy — it may still be starting up, or may have failed silently. Check `launchctl list | grep com.preflight.dashboard` and `~/.newrelic-preflight/dashboard.log`.',
              );
            }
            print(
              '  To stop: preflight uninstall  (or: launchctl unload ~/Library/LaunchAgents/com.preflight.dashboard.plist)',
            );
          } catch (err) {
            print(
              `⚠ Could not install dashboard daemon: ${err instanceof Error ? err.message : String(err)}`,
            );
            print('  You can start the dashboard manually at any time with: preflight --local');
          }
        } else {
          print('\n⚠ Cannot install dashboard daemon — preflight not found on PATH.');
          print(
            '  Fix PATH first, then run: preflight setup  (or start manually: preflight --local)',
          );
        }
      }
    } else if ((mode === 'local' || mode === 'both') && process.platform === 'linux') {
      // Covers both native Linux and WSL — neither has an integrated system daemon manager.
      if (wslEnv) {
        print(`\n  ℹ WSL detected — background dashboard daemon is not available.`);
      } else {
        print(`\n  ℹ No system daemon manager available on Linux.`);
      }
      print(
        `  To keep the dashboard running, start it in a background terminal before launching Claude Code:`,
      );
      print(`    preflight --local &`);
      print(`  Or add it to your ~/.bashrc / ~/.zshrc so it starts automatically with your shell.`);
    }

    // Step 7: Auto-update schedule (macOS only)
    const updateSupport = process.platform === 'darwin' ? detectUpdateSupport() : null;
    if (updateSupport !== null && !updateSupport.supported) {
      print(
        updateSupport.blocker === 'no-git'
          ? '\n  ℹ Auto-update needs git on PATH. Install git (https://git-scm.com), then run: preflight schedule --time HH:MM'
          : `\n  ℹ Auto-update needs a source clone. To upgrade, run: ${upgradeCommandFor(updateSupport.blocker)}`,
      );
    } else if (updateSupport !== null) {
      const enableUpdate = await ask.confirm({
        message: 'Enable daily auto-updates?',
        initialValue: true,
      });
      if (enableUpdate) {
        const timeStr = await ask.text({
          message: 'Update time (24h HH:MM)',
          placeholder: '08:00',
          defaultValue: '08:00',
        });
        const match = timeStr.match(/^(\d{1,2}):(\d{2})$/);
        const parsedHour = match ? parseInt(match[1], 10) : -1;
        const parsedMinute = match ? parseInt(match[2], 10) : -1;
        const validTime =
          parsedHour >= 0 && parsedHour <= 23 && parsedMinute >= 0 && parsedMinute <= 59;
        const hour = validTime ? parsedHour : 8;
        const minute = validTime ? parsedMinute : 0;
        if (!validTime && timeStr !== '08:00') {
          print(`⚠ Invalid time "${timeStr}", using default 08:00.`);
        }
        const hh = String(hour).padStart(2, '0');
        const mm = String(minute).padStart(2, '0');
        const binaryPath = resolveBinaryPath();
        if (binaryPath) {
          try {
            installSchedule(binaryPath, hour, minute);
            print(`✓ Daily auto-update scheduled for ${hh}:${mm}`);
          } catch {
            print(`⚠ Could not register schedule — run: preflight schedule --time ${hh}:${mm}`);
          }
        } else {
          print('\n⚠ Cannot schedule — preflight not found on PATH.');
          print(`  Run preflight schedule --time ${hh}:${mm} after fixing PATH.`);
        }
      }
    }

    // Step 8: Dashboard deploy — show manual command
    if (mode !== 'local') {
      const regionCliFlag = getRegion(collectorHost ?? 'us').cliFlag;
      const regionFlag = regionCliFlag ? ` ${regionCliFlag}` : '';
      // Mask the API key in printed commands — users copy these snippets to
      // terminals, docs, and chat messages, and the raw key could be captured.
      const apiKeyVar = nrApiKey
        ? `NEW_RELIC_API_KEY=${nrApiKey.slice(0, 8)}...`
        : 'NEW_RELIC_API_KEY=<NRAK-...>';
      print('\nTo deploy dashboards, run:');
      print(
        `  ${apiKeyVar} NEW_RELIC_ACCOUNT_ID=${accountId || '<account-id>'} preflight deploy-dashboards --all${regionFlag}`,
      );
      print(`\nFor a personal dashboard pre-filtered to you:`);
      print(
        `  ${apiKeyVar} NEW_RELIC_ACCOUNT_ID=${accountId || '<account-id>'} preflight deploy-dashboards ai-coding-assistant-personal.json --developer ${developer}${regionFlag}`,
      );

      print(`\nFor personal alerts scoped to you:`);
      print(
        `  ${apiKeyVar} NEW_RELIC_ACCOUNT_ID=${accountId || '<account-id>'} preflight deploy-alerts --developer ${developer}${regionFlag}`,
      );
    } else if (mode === 'local') {
      print(`\nLocal mode selected — dashboard and metrics will be available locally.`);
    }

    // Last question: usage reports, asked only when nothing else (highSecurity,
    // DO_NOT_TRACK, the env var, CI, config.json) already decides it. The
    // highSecurity and storage values follow the server's env-over-file order.
    await askUsageReportsInWizard({
      highSecurity:
        parseEnvBool(process.env.NEW_RELIC_AI_HIGH_SECURITY) ?? config.highSecurity === true,
      configValue: typeof config.usageReports === 'boolean' ? config.usageReports : undefined,
      storagePath:
        process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ??
        (typeof config.storagePath === 'string' ? config.storagePath : undefined),
      print,
    });

    // The MCP server is launched automatically by Claude Code based on the
    // .mcp.json entry written above — there is no manual start step. Telling
    // users to run `preflight --stdio` themselves leads them to
    // start a second process that competes with the auto-launched one for
    // the buffer file lock and produces interleaved metrics.
    const dashboardUrl = `http://127.0.0.1:${dashboardPort ?? 7777}`;
    const nextSteps = [
      'Start a new Claude Code session. The MCP server and hooks load at session start,',
      'so if you ran setup inside a session, exit it and start a fresh one.',
    ];
    if (mode === 'cloud') {
      nextSteps.push('', 'Metrics appear in your New Relic dashboards within a few minutes.');
    } else if (!dashboardRunning) {
      nextSteps.push('', `Then open the dashboard: ${dashboardUrl}`);
    }
    nextSteps.push(
      '',
      'On first launch only nr_observe_health and nr_observe_get_config are listed, until',
      'the first tool call fires the hook. All tools appear automatically after that.',
    );
    note(nextSteps.join('\n'), 'Next steps');
    if (dashboardRunning) {
      const open = await ask.confirm({
        message: `Open the dashboard now? It's running at ${dashboardUrl}`,
        initialValue: true,
      });
      if (open && !openUrl(dashboardUrl)) print(`Couldn't open a browser. Go to ${dashboardUrl}`);
    }
    outro('✓ Setup complete.');
  } catch (err) {
    if (!(err instanceof WizardCancelled)) throw err;
    cancel('Setup cancelled. Anything already written stays as it is.');
    process.exitCode = 130;
  }
}
