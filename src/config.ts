import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { createLogger } from './core/index.js';
import type { LogLevel } from './core/index.js';
import type { CliOptions } from './types.js';
import type { UpstreamConfig } from './proxy/types.js';
import type { PersonalAlertThresholds } from './alerts/types.js';
import { DEFAULT_PERSONAL_THRESHOLDS } from './alerts/types.js';
import {
  REDACTION_PATTERNS as DEFAULT_REDACTION_PATTERNS,
  cutAtWord,
  redactSecrets,
  redactTokens,
} from './redaction-patterns.js';
import { resolveRecordContent } from './record-content-gate.js';
import { projectIdFromRemote, stripRemoteCredentials } from './lib/git-remote.js';
import {
  MAX_REPORTED_SPEND_USD,
  isPeriodKind,
  isValidReportedAmountUsd,
} from './lib/reported-spend.js';
import { validateTiers, DEFAULT_TIER_NAME, WILDCARD_EVENT_TYPE } from './transport/tier-types.js';
import type { ResolvedTier } from './transport/tier-types.js';
import {
  SecretCommandError,
  isSecretConfigured,
  resolveSecret,
  resolveSecretCommand,
} from './secret-command.js';
import type { ResolvedSecret, SecretSources } from './secret-command.js';

const logger = createLogger('mcp-config');

export const VALID_MODES = ['cloud', 'local', 'both'] as const;
export type Mode = (typeof VALID_MODES)[number];

export type CompanionModeSource =
  'env NR_AI_COMPANION_MODE' | 'config file' | 'detected Claude Code OTel export' | 'default';

export interface ResolvedCompanionMode {
  readonly value: boolean;
  readonly source: CompanionModeSource;
}

function otlpEndpointIsNewRelic(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    const url = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`);
    return url.hostname === 'nr-data.net' || url.hostname.endsWith('.nr-data.net');
  } catch {
    return false;
  }
}

const SDK_DEFAULT_OTLP_HTTP_ENDPOINT = 'http://localhost:4318';
const SDK_DEFAULT_OTLP_GRPC_ENDPOINT = 'http://localhost:4317';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::']);

function bareHost(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

function reachesReceiverHost(clientHost: string, bindAddress: string): boolean {
  const client = bareHost(clientHost);
  const bind = bareHost(bindAddress);
  if (client === bind) return true;
  return LOOPBACK_HOSTS.has(client) && (LOOPBACK_HOSTS.has(bind) || WILDCARD_HOSTS.has(bind));
}

/**
 * Detects the setup where companion mode is off yet Claude Code's cost metrics
 * reach New Relic through Preflight's receiver, so New Relic counts cost twice.
 * Deliberately imprecise, and used only for a `preflight doctor` warning:
 * auto-enabling companion mode on this signal would drop cost from New Relic
 * whenever the proxy is not actually forwarding.
 */
export function findReceiverDoubleCount(
  env: NodeJS.ProcessEnv,
  config: Pick<McpServerConfig, 'otlp' | 'companionMode'>,
): { readonly grpc: boolean } | null {
  const { receiverEnabled, receiverPort, receiverBindAddress, forwardEndpoint } = config.otlp;
  if (
    config.companionMode ||
    !receiverEnabled ||
    !otlpEndpointIsNewRelic(forwardEndpoint ?? undefined)
  ) {
    return null;
  }
  const exporters = (env.OTEL_METRICS_EXPORTER ?? '').split(',').map((e) => e.trim());
  if (parseEnvBool(env.CLAUDE_CODE_ENABLE_TELEMETRY) !== true || !exporters.includes('otlp')) {
    return null;
  }
  const protocol = env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL;
  const grpc = protocol === 'grpc';
  const endpoint =
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ||
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    (grpc ? SDK_DEFAULT_OTLP_GRPC_ENDPOINT : SDK_DEFAULT_OTLP_HTTP_ENDPOINT);
  try {
    const url = new URL(endpoint.includes('://') ? endpoint : `http://${endpoint}`);
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (port !== receiverPort || !reachesReceiverHost(url.hostname, receiverBindAddress)) {
      return null;
    }
  } catch {
    return null;
  }
  return { grpc };
}

/**
 * Companion mode only prevents double-counting when Claude Code's own OTel
 * metrics also land in New Relic. Detection requires an nr-data.net endpoint:
 * turning it on for an export that goes elsewhere would drop Preflight's cost
 * gauges from New Relic with nothing replacing them.
 */
export function resolveCompanionMode(
  env: NodeJS.ProcessEnv,
  fileValue: boolean | undefined,
): ResolvedCompanionMode {
  const envValue = parseEnvBool(env.NR_AI_COMPANION_MODE);
  if (envValue !== undefined) return { value: envValue, source: 'env NR_AI_COMPANION_MODE' };
  if (fileValue !== undefined) return { value: fileValue, source: 'config file' };

  const exporters = (env.OTEL_METRICS_EXPORTER ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '' && e !== 'none');
  const endpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (
    parseEnvBool(env.CLAUDE_CODE_ENABLE_TELEMETRY) === true &&
    exporters.includes('otlp') &&
    otlpEndpointIsNewRelic(endpoint)
  ) {
    return { value: true, source: 'detected Claude Code OTel export' };
  }
  return { value: false, source: 'default' };
}

export interface McpServerConfig {
  readonly licenseKey?: string;
  readonly accountId?: string;
  /** Config-file schema version. Defaults to 1; see CURRENT_CONFIG_VERSION. */
  readonly configVersion: number;
  readonly appName: string;
  readonly developer: string;
  readonly teamId: string | null;
  readonly projectId: string | null;
  readonly orgId: string | null;
  readonly repoUrl: string | null;
  /** Dedicated opt-out for `repoUrl`, independent of `projectId`'s. Defaults true. */
  readonly repoUrlEnabled: boolean;
  readonly model: string;
  readonly enabled: boolean;
  readonly highSecurity: boolean;
  readonly recordContent: boolean;
  /** Background fetch of LiteLLM prices for models the bundled table lacks. Forced false by highSecurity. */
  readonly pricingRefresh: boolean;
  /** HTML artifact index in the local dashboard. Experimental. Forced false by highSecurity. */
  readonly experimentalArtifacts: boolean;
  /**
   * Set when this org also enables Claude Code's built-in OTel export, so the
   * same session isn't ingested twice into a blended "org AI spend" dashboard
   * (session_id === OTel's session.id). See docs/ADVANCED.md § Companion mode.
   */
  readonly companionMode: boolean;
  /**
   * Lets the `nr_observe_install_hooks` MCP tool rewrite ~/.claude/settings.json.
   * Default false: any connected MCP client can call the tool, so it is opt-in.
   * See docs/ADVANCED.md § allowHeadlessInstall.
   */
  readonly allowHeadlessInstall: boolean;
  /**
   * `usageReports` from config.json. `false` turns usage reports off; `true` is
   * ignored, since only the person's own yes turns them on. See
   * src/usage-reports/resolve.ts for the full order.
   */
  readonly usageReports?: boolean;
  /** Source of the resolved companionMode value (env, config file, detected, or default). */
  readonly companionModeSource: CompanionModeSource;
  readonly redactionPatterns: readonly RegExp[];
  readonly hookBufferPath: string;
  readonly storagePath: string;
  readonly harvestIntervalMs: { readonly events: number; readonly metrics: number };
  readonly sessionBudgetUsd: number | null;
  readonly dailyBudgetUsd: number | null;
  readonly weeklyBudgetUsd: number | null;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly collectorHost: string | null;
  readonly proxyUpstreams: readonly UpstreamConfig[];
  readonly nrApiKey: string | null;
  /** Which source supplied each secret. Never the value. */
  readonly secretSources: SecretSources;
  /** Path to a custom pricing JSON file, applied via `initPricing()`. See `NEW_RELIC_AI_CUSTOM_PRICING_FILE`. */
  readonly customPricingFile: string | null;
  /**
   * Flat discount multiplier (0 < x ≤ 1) applied to every dollar figure
   * `CostTracker` computes, so an org's contracted rate is reflected instead
   * of list price. Mirrors Claude Code's own `modelPricing.multiplier`
   * semantics without reading Claude Code's managed settings directly —
   * those are delivered through several mechanisms (server-managed,
   * MDM, a `managed-settings.json` file, a policy helper), only one of which
   * is a static file, and only the winning source is actually in effect, so
   * auto-discovery would risk silently applying a stale/overridden rate.
   * `null`/unset: no correction. See `NEW_RELIC_AI_COST_RATE_MULTIPLIER`.
   */
  readonly costRateMultiplier: number | null;
  /**
   * Applies the 1.1x US-only-inference premium Claude Code itself applies
   * for data-residency workspaces (see
   * https://platform.claude.com/docs/en/about-claude/pricing#data-residency-pricing),
   * multiplicatively combined with `costRateMultiplier` when both are set.
   * Preflight cannot detect residency-billed responses on its own (no hook
   * or event exposes it), so this is an explicit opt-in, not automatic.
   * See `NEW_RELIC_AI_DATA_RESIDENCY_PREMIUM`.
   */
  readonly dataResidencyPremium: boolean;
  readonly digestWebhookUrl: string | null;
  /** Default: 90. `null` disables retention (only reachable via an explicit `null` in config.json). */
  readonly retainSessionsDays: number | null;
  readonly personalAlertThresholds: PersonalAlertThresholds;
  readonly mode: Mode;
  /**
   * Multi-tier telemetry routing. Resolved in-memory at load time
   * and never persisted. When the config file has no `tiers` array, the flat
   * `licenseKey`/`accountId` wrap into a single implicit tier
   * (`name: 'default'`, `eventTypes: ['*']`), so existing single-account
   * deployments need no migration. Always `[]` when `mode === 'local'`; an
   * explicit `tiers` array under `mode: 'local'` is a config-load error.
   * See docs/ADVANCED.md § Multi-Tier Telemetry Routing.
   */
  readonly tiers: readonly ResolvedTier[];
  readonly platformTarget?: PlatformTarget;
  /**
   * OTLP-related config, grouped to match the `dashboard`/`alerts` nesting
   * precedent. The config-file schema also still accepts the legacy flat
   * top-level keys (`otlpEndpoint`, `otlpReceiverPort`, etc.) for backward
   * compatibility — see `pickOtlpValue()` in loadMcpConfig().
   */
  readonly otlp: {
    readonly endpoint: string | null;
    readonly headers: Readonly<Record<string, string>>;
    readonly transport: 'nr-events-api' | 'otlp' | 'both';
    /** Enable the local OTLP/HTTP receiver. Default: false. */
    readonly receiverEnabled: boolean;
    /** Port for the local OTLP/HTTP receiver. Default: 4318. */
    readonly receiverPort: number;
    /** Bind address for the local OTLP/HTTP receiver. Default: '127.0.0.1'. */
    readonly receiverBindAddress: string;
    /**
     * OTLP forward endpoint — where to relay received spans.
     * Defaults to New Relic US OTLP endpoint when licenseKey is present.
     * Set to null to disable forwarding (receive and enrich only, then drop).
     */
    readonly forwardEndpoint: string | null;
    /**
     * HTTP headers added to every OTLP forward request (e.g. `{ 'api-key': licenseKey }`).
     * Defaults to `{ 'api-key': licenseKey }` when licenseKey is present.
     * Configurable via NR_AI_OTLP_FORWARD_HEADERS (comma-separated key=value pairs).
     */
    readonly forwardHeaders: Readonly<Record<string, string>>;
  };
  readonly dashboard: {
    readonly port: number;
    readonly host: string;
    readonly openOnStart: boolean;
  };
  /**
   * Local-alerts engine config block. Defaults: enabled=true when mode is
   * not 'cloud', interval=30s, OS notifications off, log retention 10 MB,
   * rules file at ~/.newrelic-preflight/alerts/rules.json.
   */
  readonly alerts: {
    readonly enabled: boolean;
    readonly evaluationIntervalSeconds: number;
    readonly osNotifications: boolean;
    readonly logRetentionMb: number;
    readonly rulesPath: string;
  };
  readonly homelabServerUrl: string | null;
  readonly homelabToken: string | null;
  readonly homelabServer: {
    readonly port: number;
    readonly bindAddress: string;
  };
}

export const DEFAULT_STORAGE_PATH = resolve(homedir(), '.newrelic-preflight');

// Day counts for `retainSessionsDays`, keyed by the name users write in
// `retentionPolicy` or NEW_RELIC_AI_RETENTION_POLICY. `default` is also the
// fallback when nothing at any level sets retention.
export const RETENTION_PRESETS = {
  default: 90,
  'gdpr-minimisation': 30,
  'soc2-audit': 365,
  'hipaa-audit': 2190,
  minimal: 7,
} as const;

export type RetentionPolicy = keyof typeof RETENTION_PRESETS;

export function isRetentionPolicy(value: unknown): value is RetentionPolicy {
  return typeof value === 'string' && Object.hasOwn(RETENTION_PRESETS, value);
}

// Largest day count a preset sets. The dashboard's retention input accepts up
// to this so it can show and save every preset's value.
export const MAX_RETAIN_SESSIONS_DAYS = Math.max(...Object.values(RETENTION_PRESETS));

/**
 * Bump when a change to config.json's shape is non-additive (a field is
 * renamed, moved, or removed) so a future migration path has something to
 * branch on. Every change to date has been additive — including the `otlp`
 * nested object below, which was introduced as an accept-both addition
 * rather than a breaking rename — so this has never moved past 1.
 */
const CURRENT_CONFIG_VERSION = 1;

export type PlatformTarget = 'native' | 'wsl-windows-cc' | 'wsl-linux-cc';

// argv array only: a single string would invite shell-style quoting that
// Preflight never interprets, since the command runs without a shell.
export const SecretCommandSchema = z.array(z.string().min(1)).min(1);

export const ReportedSpendEntrySchema = z.object({
  periodKind: z.string().refine(isPeriodKind, "must be 'daily' or 'weekly'"),
  amountUsd: z
    .number()
    .refine(isValidReportedAmountUsd, `must be from 0 to ${MAX_REPORTED_SPEND_USD}`),
  asOf: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be a timestamp'),
});

export const ConfigFileSchema = z
  .object({
    configVersion: z.number().int().optional(),
    licenseKey: z.string().optional(),
    accountId: z.string().optional(),
    appName: z.string().optional(),
    developer: z.string().optional(),
    teamId: z.string().nullable().optional(),
    projectId: z.string().nullable().optional(),
    orgId: z.string().nullable().optional(),
    repoUrl: z.string().nullable().optional(),
    repoUrlEnabled: z.boolean().optional(),
    model: z.string().optional(),
    enabled: z.boolean().optional(),
    highSecurity: z.boolean().optional(),
    recordContent: z.boolean().optional(),
    pricingRefresh: z.boolean().optional(),
    experimentalArtifacts: z.boolean().optional(),
    companionMode: z.boolean().optional(),
    allowHeadlessInstall: z.boolean().optional(),
    usageReports: z.boolean().optional(),
    storagePath: z.string().optional(),
    hookBufferPath: z.string().optional(),
    harvestEventsMs: z.number().optional(),
    harvestMetricsMs: z.number().optional(),
    sessionBudgetUsd: z.number().nullable().optional(),
    dailyBudgetUsd: z.number().nullable().optional(),
    weeklyBudgetUsd: z.number().nullable().optional(),
    port: z.number().optional(),
    logLevel: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    collectorHost: z.string().nullable().optional(),
    proxyUpstreams: z.array(z.unknown()).optional(),
    // Shape validation lives in validateTiers() (transport/tier-types.ts), not
    // here — same split as `proxyUpstreams` above. Zod would otherwise
    // pre-empt validateTiers()'s specific, actionable error messages with a
    // generic union-mismatch issue.
    tiers: z.array(z.unknown()).optional(),
    nrApiKey: z.string().nullable().optional(),
    licenseKeyCommand: SecretCommandSchema.optional(),
    nrApiKeyCommand: SecretCommandSchema.optional(),
    digestWebhookUrlCommand: SecretCommandSchema.optional(),
    customPricingFile: z.string().nullable().optional(),
    costRateMultiplier: z.number().nullable().optional(),
    dataResidencyPremium: z.boolean().optional(),
    digestWebhookUrl: z.string().nullable().optional(),
    retainSessionsDays: z.number().nullable().optional(),
    retentionPolicy: z.string().optional(),
    reportedSpend: z.array(ReportedSpendEntrySchema).optional(),
    reportedSpendFile: z.string().nullable().optional(),
    // Legacy flat OTLP fields — deprecated in favor of the nested `otlp`
    // object below, but still accepted for backward compatibility (using
    // one logs a deprecation warning; see pickOtlpValue() in loadMcpConfig).
    otlpEndpoint: z.string().nullable().optional(),
    otlpHeaders: z.record(z.string(), z.string()).optional(),
    transport: z.enum(['nr-events-api', 'otlp', 'both']).optional(),
    otlpReceiverEnabled: z.boolean().optional(),
    otlpReceiverPort: z.number().optional(),
    otlpReceiverBindAddress: z.string().optional(),
    otlpForwardEndpoint: z.string().nullable().optional(),
    otlpForwardHeaders: z.record(z.string(), z.string()).optional(),
    mode: z.enum(VALID_MODES).optional(),
    platformTarget: z.enum(['native', 'wsl-windows-cc', 'wsl-linux-cc']).optional(),
    otlp: z
      .object({
        endpoint: z.string().nullable().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        transport: z.enum(['nr-events-api', 'otlp', 'both']).optional(),
        receiverEnabled: z.boolean().optional(),
        receiverPort: z.number().optional(),
        receiverBindAddress: z.string().optional(),
        forwardEndpoint: z.string().nullable().optional(),
        forwardHeaders: z.record(z.string(), z.string()).optional(),
      })
      .passthrough()
      .optional(),
    alerts: z
      .object({
        personal: z
          .object({
            dailyCostUsd: z.number().optional(),
            sessionCostUsd: z.number().optional(),
            efficiencyScoreMin: z.number().optional(),
            stuckLoopCountMax: z.number().optional(),
            antiPatternCountMax: z.number().optional(),
          })
          .passthrough()
          .optional(),
        enabled: z.boolean().optional(),
        evaluationIntervalSeconds: z.number().int().min(5).max(300).optional(),
        osNotifications: z.boolean().optional(),
        logRetentionMb: z.number().min(1).max(1024).optional(),
        rulesPath: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    dashboard: z
      .object({
        port: z.number().int().min(1).max(65535).optional(),
        host: z.string().optional(),
        openOnStart: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    homelabServerUrl: z.string().nullable().optional(),
    homelabToken: z.string().nullable().optional(),
    homelabServer: z
      .object({
        port: z.number().int().min(1).max(65535).optional(),
        bindAddress: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  // Pre-launch we want graceful tolerance of unknown keys so that an older
  // ~/.newrelic-preflight/config.json doesn't brick the server on upgrade. Unknown
  // keys at every level (top-level, alerts, dashboard) are reported via
  // logger.warn at load time (see loadMcpConfig) so users still get a hint
  // without a fatal crash. Nested objects also use .passthrough() so the
  // warn block can see typos like `dashboard.openOnStarrt`.
  .passthrough();

// strip control chars and truncate before the value reaches any NR event field or log
export function sanitizeDeveloper(raw: string): string {
  return (
    raw
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 128) || 'unknown'
  );
}

/**
 * Produces a lowercase, NRQL-safe identifier from a raw developer name.
 * "John Doe" → "john_doe", "my.user@host" → "my_user_host"
 */
export function normalizeDeveloperName(raw: string): string {
  const normalized = raw
    .replace(/[\x00-\x1f\x7f]/g, '') // strip control chars
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '_'); // collapse non-alphanumeric runs to _

  // Trim leading/trailing underscores with an index walk instead of
  // anchored-quantifier regexes (/^_+/ and /_+$/) — the latter causes
  // O(n²) backtracking on underscore-heavy strings (CodeQL js/polynomial-redos).
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '_') start++;
  while (end > start && normalized[end - 1] === '_') end--;
  return (normalized.slice(start, end) || 'unknown').slice(0, 64);
}

function sanitizeOrgField(value: string | null | undefined): string | null {
  if (!value) return null;
  const sanitized = value
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 128);
  return sanitized || null;
}

// execSync's default stdio inherits stderr, so outside a repo git's "fatal:
// not a git repository" would reach the terminal of every CLI command that
// loads config (e.g. `preflight setup` run from ~). A failed lookup already
// falls back via the catch below; the message is never useful.
const GIT_STDIO: ['ignore', 'pipe', 'ignore'] = ['ignore', 'pipe', 'ignore'];

function inferDeveloper(): string {
  if (process.env.USER) return sanitizeDeveloper(process.env.USER);
  if (process.env.USERNAME) return sanitizeDeveloper(process.env.USERNAME);
  try {
    return sanitizeDeveloper(
      execSync('git config user.name', {
        encoding: 'utf-8',
        timeout: 2000,
        stdio: GIT_STDIO,
        env: { ...process.env },
      }).trim(),
    );
  } catch {
    return 'unknown';
  }
}

function getGitRemoteUrl(): string | null {
  try {
    return execSync('git remote get-url origin', {
      encoding: 'utf-8',
      timeout: 2000,
      stdio: GIT_STDIO,
      // GIT_DIR/GIT_WORK_TREE (set by git for hook subprocesses, e.g. this
      // process running under husky's pre-push) override the cwd-implied
      // repo, silently redirecting this call to whatever repo the ambient
      // env points at. See local-session-aggregator.ts's GIT_OPTS for the
      // same guard.
      env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
    }).trim();
  } catch {
    return null;
  }
}

function inferProjectId(): string | null {
  return projectIdFromRemote(getGitRemoteUrl());
}

export function parseEnvBool(raw: string | undefined): boolean | undefined {
  const val = raw?.trim().toLowerCase();
  if (val === 'true' || val === '1' || val === 'yes' || val === 'y' || val === 'on') return true;
  if (val === 'false' || val === '0' || val === 'no' || val === 'n' || val === 'off') return false;
  return undefined;
}

function envBool(key: string, defaultValue: boolean): boolean {
  return parseEnvBool(process.env[key]) ?? defaultValue;
}

// Applied to every return path of envInt (not just the parsed-env-var one) so
// a bounds-checked call site is protected uniformly regardless of whether the
// value actually came from the env var or from its (often config-file- or
// CLI-derived) `defaultValue` argument.
function clampNumber(value: number, bounds?: { min?: number; max?: number }): number {
  if (bounds?.min !== undefined && value < bounds.min) return bounds.min;
  if (bounds?.max !== undefined && value > bounds.max) return bounds.max;
  return value;
}

function envInt(
  key: string,
  defaultValue: number,
  bounds?: { min?: number; max?: number },
): number {
  const val = process.env[key];
  if (val === undefined) return clampNumber(defaultValue, bounds);
  const parsed = parseInt(val, 10);
  if (Number.isNaN(parsed)) return clampNumber(defaultValue, bounds);
  return clampNumber(parsed, bounds);
}

export function parseLogLevel(raw: string | undefined): LogLevel | undefined {
  const val = raw?.toLowerCase();
  if (val === 'debug' || val === 'info' || val === 'warn' || val === 'error') return val;
  return undefined;
}

/**
 * Documented order: the CLI flag, then NEW_RELIC_AI_MCP_LOG_LEVEL, then
 * NEW_RELIC_AI_LOG_LEVEL (the variable the shared logger reads), then the
 * config file's logLevel, then 'info'.
 */
function resolveConfiguredLogLevel(
  cliLevel: LogLevel | undefined,
  fileLevel: LogLevel | undefined,
): LogLevel {
  return (
    cliLevel ??
    parseLogLevel(process.env.NEW_RELIC_AI_MCP_LOG_LEVEL) ??
    parseLogLevel(process.env.NEW_RELIC_AI_LOG_LEVEL) ??
    fileLevel ??
    'info'
  );
}

/**
 * The level the logger starts with, before the full config loads. It follows
 * the same order as loadMcpConfig(). A config file that fails to load counts as
 * empty here, because loadMcpConfig() reports that error once the config loads.
 */
export function resolveStartupLogLevel(
  cliLevel: LogLevel | undefined,
  configPath: string | null,
): LogLevel {
  let file: z.infer<typeof ConfigFileSchema> = {};
  try {
    file = loadConfigFile(configPath ?? resolve(DEFAULT_STORAGE_PATH, 'config.json'), {
      quiet: true,
    });
  } catch {
    // Reported by loadMcpConfig() when the config loads.
  }
  return resolveConfiguredLogLevel(cliLevel, file.logLevel);
}

function loadConfigFile(
  filePath: string,
  options: { quiet?: boolean } = {},
): z.infer<typeof ConfigFileSchema> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (!options.quiet) {
      logger.error('Invalid JSON in config file', {
        filePath,
        error: errorMsg,
      });
    }
    throw new Error(`Config file parsing failed at ${filePath}: ${errorMsg}`);
  }
  const validation = ConfigFileSchema.safeParse(parsed);
  if (!validation.success) {
    const issues = validation.error.issues
      .map((issue) => {
        const path = issue.path.join('.');
        return `${path || 'root'}: ${issue.message}`;
      })
      .join('; ');
    if (!options.quiet) {
      logger.error('Config file validation failed', {
        filePath,
        issues,
      });
    }
    throw new Error(`Config file validation failed at ${filePath}: ${issues}`);
  }
  return validation.data;
}

function resolveCollectorHost(
  licenseKey: string | undefined,
  explicit: string | null,
): string | null {
  if (explicit) return explicit;
  if (licenseKey?.toLowerCase().startsWith('eu01')) {
    return 'eu';
  }
  return null;
}

function isValidUpstream(u: unknown): u is UpstreamConfig {
  if (typeof u !== 'object' || u === null) return false;
  const obj = u as Record<string, unknown>;
  if (typeof obj.name !== 'string') return false;
  if (obj.transportType !== 'http' && obj.transportType !== 'stdio') return false;
  if (obj.transportType === 'http' && typeof obj.url !== 'string') return false;
  if (obj.transportType === 'stdio' && typeof obj.command !== 'string') return false;
  return true;
}

function parseOtlpHeaders(headerString: string | undefined): Record<string, string> {
  if (!headerString) return {};
  const result: Record<string, string> = {};
  const pairs = headerString.split(',');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx < 1) continue;
    const key = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (key && value) {
      result[key] = value;
    }
  }
  return result;
}

// Resolves a config-file OTLP field: the new nested `otlp.X` value wins when
// present; otherwise falls back to the legacy flat top-level key, recording
// its name in `used` so the caller can warn about exactly the legacy keys
// that were actually consulted (not merely present-but-shadowed by a nested
// value for the same field).
function pickOtlpValue<T>(
  nested: T | undefined,
  flat: T | undefined,
  legacyKey: string,
  used: string[],
): T | undefined {
  if (nested !== undefined) return nested;
  if (flat !== undefined) {
    used.push(legacyKey);
    return flat;
  }
  return undefined;
}

/**
 * Validate the alerts.rulesPath value. The path is read from the user's
 * config file or NR_AI_ALERTS_RULES_PATH env var; both are user-controlled
 * but worth a defensive guard to keep an accidental misconfiguration from
 * pointing fs.watch at /etc/hosts or similar. Rules:
 *
 *   1. Must end in `.json` (case-insensitive).
 *   2. Must resolve under `storagePath` (the configured storage root).
 *
 * The default rules path is `${storagePath}/alerts/rules.json`, which
 * always passes both checks. A bad path falls back to the default with a
 * logged warning rather than throwing — one bad config field shouldn't
 * brick the whole server.
 */
function validateRulesPath(rawPath: string, storagePath: string): string {
  const fallback = resolve(storagePath, 'alerts', 'rules.json');
  if (!rawPath.toLowerCase().endsWith('.json')) {
    logger.warn('alerts.rulesPath does not end in .json — falling back to default', {
      rawPath,
      fallback,
    });
    return fallback;
  }
  const resolved = resolve(rawPath);
  const storageResolved = resolve(storagePath);
  // path.relative() + isAbsolute() is separator-agnostic (see static-handler.ts,
  // fixed for the same bug class) — a hand-rolled prefix check hardcodes
  // '/' and silently fails every containment check on Windows, where resolve()
  // returns backslash-separated paths.
  const rel = relative(storageResolved, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    logger.warn('alerts.rulesPath resolves outside storagePath — falling back to default', {
      rawPath,
      resolved,
      storagePath: storageResolved,
      fallback,
    });
    return fallback;
  }
  return resolved;
}

// Config-file-sourced numeric fields (budgets, retention) validate positivity
// only on the env-var path today — a negative/zero value in config.json
// silently disables the guardrail with no warning, unlike every other
// malformed-input path in this file (see validateRulesPath, dashboard.host,
// parseProxyUpstreams). Callers decide their own fallback value; this only
// validates and logs.
function validateFilePositiveNumber(value: number, fieldName: string): boolean {
  if (Number.isFinite(value) && value > 0) return true;
  logger.warn(`${fieldName} in config file must be a positive number — ignoring value`, {
    fieldName,
    value,
  });
  return false;
}

function policyFromName(raw: string | undefined, source: string): RetentionPolicy | null {
  if (raw === undefined || raw === '') return null;
  const name = raw.trim().toLowerCase();
  if (isRetentionPolicy(name)) return name;
  logger.warn(
    `Unknown retention policy "${raw}" in ${source} — ignoring it. Valid names: ${Object.keys(RETENTION_PRESETS).join(', ')}`,
    { source, value: raw },
  );
  return null;
}

// Precedence: env days > env policy > file days > file policy > default. An
// explicit day count beats a preset at the same level. A file `null` is an
// opt-out, so it also beats the file policy.
function resolveRetainSessionsDays(file: {
  retainSessionsDays?: number | null;
  retentionPolicy?: string;
}): number | null {
  const envDays = process.env.NEW_RELIC_AI_RETAIN_SESSIONS_DAYS;
  if (envDays !== undefined && envDays !== '') {
    const v = parseInt(envDays, 10);
    if (Number.isFinite(v) && v > 0) return v;
  }
  const envPolicy = policyFromName(
    process.env.NEW_RELIC_AI_RETENTION_POLICY,
    'NEW_RELIC_AI_RETENTION_POLICY',
  );
  if (envPolicy !== null) return RETENTION_PRESETS[envPolicy];
  if (typeof file.retainSessionsDays === 'number') {
    // An invalid (non-positive) value falls through rather than to null:
    // null already means an explicit opt-out, and a typo'd negative number is
    // a mistake, not an opt-out.
    if (validateFilePositiveNumber(file.retainSessionsDays, 'retainSessionsDays')) {
      return file.retainSessionsDays;
    }
  } else if (file.retainSessionsDays === null) {
    return null;
  }
  const filePolicy = policyFromName(file.retentionPolicy, 'retentionPolicy');
  if (filePolicy !== null) return RETENTION_PRESETS[filePolicy];
  return RETENTION_PRESETS.default;
}

// costRateMultiplier is a discount factor, not an arbitrary positive number —
// mirrors the bound Claude Code itself enforces on modelPricing.multiplier
// (docs/settings-reference#modelpricing: "greater than 0 and at most 1").
// A value above 1 would silently inflate every cost figure, the opposite of
// this field's purpose, so it gets its own validator rather than reusing
// validateFilePositiveNumber.
function validateFileRatio(value: number, fieldName: string): boolean {
  if (Number.isFinite(value) && value > 0 && value <= 1) return true;
  logger.warn(
    `${fieldName} in config file must be a number greater than 0 and at most 1 — ignoring value`,
    {
      fieldName,
      value,
    },
  );
  return false;
}

function parseProxyUpstreams(
  envValue: string | undefined,
  fileValue: unknown,
): readonly UpstreamConfig[] {
  // Env var takes precedence (JSON string)
  if (envValue) {
    try {
      const parsed = JSON.parse(envValue);
      if (!Array.isArray(parsed)) {
        logger.warn(
          'NEW_RELIC_AI_MCP_PROXY_UPSTREAMS must be a JSON array — ignoring env var value',
        );
      } else {
        const valid = parsed.filter((u: unknown) => {
          if (isValidUpstream(u)) return true;
          logger.warn(
            'Skipping invalid proxy upstream entry (missing name, transportType, or url/command)',
            { entry: u },
          );
          return false;
        });
        return valid as UpstreamConfig[];
      }
    } catch {
      logger.warn('Invalid JSON in NEW_RELIC_AI_MCP_PROXY_UPSTREAMS env var');
    }
  }
  // Config file
  if (Array.isArray(fileValue)) {
    const valid = fileValue.filter((u: unknown) => {
      if (isValidUpstream(u)) return true;
      logger.warn(
        'Skipping invalid proxy upstream entry (missing name, transportType, or url/command)',
        { entry: u },
      );
      return false;
    });
    return valid as UpstreamConfig[];
  }
  return [];
}

/**
 * Thrown by `loadMcpConfig()` when the mode exports to New Relic but a
 * credential it needs is unset. `--local` falls back to local mode on this
 * type (#479), so the message can change without breaking that fallback.
 */
export class MissingCloudCredentialError extends Error {
  readonly missingField: 'licenseKey';
  readonly mode: Mode;

  constructor(missingField: 'licenseKey', mode: Mode, configFilePath: string) {
    super(
      `Missing required configuration: ${missingField} (mode='${mode}'). ` +
        `Set the NEW_RELIC_LICENSE_KEY environment variable or add "${missingField}" to ` +
        configFilePath +
        ", or switch to mode='local' to skip cloud transport.",
    );
    this.name = 'MissingCloudCredentialError';
    this.missingField = missingField;
    this.mode = mode;
  }
}

/**
 * A `SecretCommandError` raised while resolving a secret that cloud export
 * needs. It keeps the helper's own message for stdio users and adds the mode
 * the config asked for, so `--local` can tell a failing helper from a missing
 * credential and still fall back to local mode.
 */
export class CloudSecretCommandError extends SecretCommandError {
  readonly mode: Mode;

  constructor(original: SecretCommandError, mode: Mode) {
    super(original.field, original.failure);
    this.message = original.message;
    this.cause = original;
    this.mode = mode;
  }
}

/**
 * The startup-resolved digest webhook URL when a source that outranks the
 * file's `digestWebhookUrl` (env var or digestWebhookUrlCommand) supplied it.
 * Undefined means "read the file at send time".
 */
export function digestWebhookUrlOverride(
  config: Pick<McpServerConfig, 'digestWebhookUrl' | 'secretSources'>,
): string | undefined {
  return digestWebhookUrlOverrideSource(config)
    ? (config.digestWebhookUrl ?? undefined)
    : undefined;
}

/** Which source is overriding the file's `digestWebhookUrl`, if any. */
export function digestWebhookUrlOverrideSource(
  config: Pick<McpServerConfig, 'digestWebhookUrl' | 'secretSources'>,
): 'env' | 'command' | undefined {
  const source = config.secretSources.digestWebhookUrl;
  return (source === 'env' || source === 'command') && config.digestWebhookUrl !== null
    ? source
    : undefined;
}

export interface LoadMcpConfigOptions {
  /**
   * Run the `*Command` secret helpers. Pass false from callers that poll or
   * only read non-secret fields (dashboard diagnostics, host/port lookup):
   * `secretSources` still reports `command`, but the secrets resolve to
   * undefined/null and `tiers` stays empty unless explicit.
   */
  readonly resolveSecrets?: boolean;
  /**
   * Skip the `tiers` array entirely. The `--local` fallback sets this after a
   * cloud credential failure: it reloads with `NR_AI_MODE=local`, and a
   * `tiers` array under local mode is otherwise a config error.
   */
  readonly ignoreTiers?: boolean;
}

export function loadMcpConfig(
  cliOptions?: Partial<CliOptions>,
  loadOptions: LoadMcpConfigOptions = {},
): Readonly<McpServerConfig> {
  const skipCommand = loadOptions.resolveSecrets === false;
  const configFilePath = cliOptions?.config ?? resolve(DEFAULT_STORAGE_PATH, 'config.json');
  const file = loadConfigFile(configFilePath);

  // Warn (don't crash) when the user's config file contains keys we don't
  // recognize. Schema is `.passthrough()` at every level so unknown keys come
  // through intact — surface them in logs so a typo or stale field is visible
  // to the user without bricking the server on upgrade.
  const knownTopKeys = new Set(Object.keys(ConfigFileSchema.shape));
  const unknownTopKeys = Object.keys(file).filter((k) => !knownTopKeys.has(k));
  if (unknownTopKeys.length > 0) {
    logger.warn('Unknown keys in config file (ignored)', {
      unknownFields: unknownTopKeys,
      path: configFilePath,
    });
  }
  // Nested objects: alerts, dashboard. Hardcoded known-key sets keep this
  // simple and avoid Zod schema introspection (the typed shape requires
  // unwrapping .optional() and .passthrough()). If you add a new field to
  // these schemas, add it here too.
  const knownAlertsKeys = new Set([
    'personal',
    'enabled',
    'evaluationIntervalSeconds',
    'osNotifications',
    'logRetentionMb',
    'rulesPath',
  ]);
  const knownAlertsPersonalKeys = new Set([
    'dailyCostUsd',
    'sessionCostUsd',
    'efficiencyScoreMin',
    'stuckLoopCountMax',
    'antiPatternCountMax',
  ]);
  const knownDashboardKeys = new Set(['port', 'host', 'openOnStart']);
  const knownOtlpKeys = new Set([
    'endpoint',
    'headers',
    'transport',
    'receiverEnabled',
    'receiverPort',
    'receiverBindAddress',
    'forwardEndpoint',
    'forwardHeaders',
  ]);
  if (file.alerts && typeof file.alerts === 'object') {
    const alerts = file.alerts;
    const unknownAlertsKeys = Object.keys(alerts).filter((k) => !knownAlertsKeys.has(k));
    if (unknownAlertsKeys.length > 0) {
      logger.warn('Unknown keys in alerts config (ignored)', {
        unknownFields: unknownAlertsKeys,
        path: configFilePath,
      });
    }
    if (alerts.personal && typeof alerts.personal === 'object') {
      const personal = alerts.personal;
      const unknownAlertsPersonalKeys = Object.keys(personal).filter(
        (k) => !knownAlertsPersonalKeys.has(k),
      );
      if (unknownAlertsPersonalKeys.length > 0) {
        logger.warn('Unknown keys in alerts.personal config (ignored)', {
          unknownFields: unknownAlertsPersonalKeys,
          path: configFilePath,
        });
      }
    }
  }
  if (file.dashboard && typeof file.dashboard === 'object') {
    const dashboard = file.dashboard;
    const unknownDashboardKeys = Object.keys(dashboard).filter((k) => !knownDashboardKeys.has(k));
    if (unknownDashboardKeys.length > 0) {
      logger.warn('Unknown keys in dashboard config (ignored)', {
        unknownFields: unknownDashboardKeys,
        path: configFilePath,
      });
    }
  }
  if (file.otlp && typeof file.otlp === 'object') {
    const unknownOtlpKeys = Object.keys(file.otlp).filter((k) => !knownOtlpKeys.has(k));
    if (unknownOtlpKeys.length > 0) {
      logger.warn('Unknown keys in otlp config (ignored)', {
        unknownFields: unknownOtlpKeys,
        path: configFilePath,
      });
    }
  }

  // --- licenseKey: CLI has no flag for this, so env > licenseKeyCommand > file ---
  // Presence is checked ahead of mode resolution: an ambiguous
  // licenseKey-without-mode config must fail closed instead of silently
  // defaulting to 'cloud'. The command itself runs only after mode resolves,
  // so a local-mode process never runs it.
  const licenseKeySources = {
    env: process.env.NEW_RELIC_LICENSE_KEY,
    command: file.licenseKeyCommand,
    file: typeof file.licenseKey === 'string' ? file.licenseKey : undefined,
  };
  const licenseKeyConfigured = isSecretConfigured(licenseKeySources);

  // --- Resolve mode early so we can gate licenseKey/accountId requirements ---
  // File mode is already validated by the zod schema in loadConfigFile.
  const isValidMode = (v: string | undefined): v is Mode =>
    v !== undefined && (VALID_MODES as readonly string[]).includes(v);
  const envMode = process.env.NR_AI_MODE;
  if (envMode !== undefined && envMode !== '' && !isValidMode(envMode)) {
    throw new Error(`Invalid NR_AI_MODE='${envMode}'. Must be one of: ${VALID_MODES.join(', ')}.`);
  }
  const fileMode = file.mode as Mode | undefined;
  let mode: Mode;
  if (isValidMode(envMode)) {
    mode = envMode;
  } else if (fileMode !== undefined) {
    mode = fileMode;
  } else if (licenseKeyConfigured) {
    // Local-first default (README): telemetry export is opt-in, so a config
    // with credentials but no explicit mode must not silently export.
    throw new Error(
      'Config has a licenseKey but no explicit mode. Telemetry export is opt-in: set "mode": "cloud" (or "both") in the config file, set NR_AI_MODE, or remove the credentials for local-only use. Previous versions implicitly defaulted to cloud.',
    );
  } else {
    mode = 'local';
  }

  let licenseKeySecret: ResolvedSecret;
  try {
    licenseKeySecret = resolveSecret(
      'licenseKey',
      mode === 'local' ? { ...licenseKeySources, command: undefined } : licenseKeySources,
      { skipCommand },
    );
  } catch (err) {
    if (err instanceof SecretCommandError) throw new CloudSecretCommandError(err, mode);
    throw err;
  }
  const licenseKeyRaw = licenseKeySecret.value;

  if (
    mode !== 'local' &&
    !licenseKeyRaw &&
    !(skipCommand && licenseKeySecret.source === 'command')
  ) {
    throw new MissingCloudCredentialError('licenseKey', mode, configFilePath);
  }
  // Reject the literal string "null" — it's truthy but not a valid key
  // and would cause silent auth failures at transport time.
  if (licenseKeyRaw === 'null') {
    throw new Error(
      'Invalid licenseKey: the string "null" is not a valid New Relic license key. ' +
        'Remove it from the config file or set the correct key in NEW_RELIC_LICENSE_KEY.',
    );
  }
  // In local mode, undefined if licenseKey is missing (NR transport won't be used)
  const licenseKey = licenseKeyRaw;

  // --- accountId: env > file; a blank env var counts as unset, as for the secrets ---
  const accountIdRaw =
    (process.env.NEW_RELIC_ACCOUNT_ID?.trim() ? process.env.NEW_RELIC_ACCOUNT_ID : undefined) ??
    (typeof file.accountId === 'string' ? file.accountId : undefined);
  if (accountIdRaw && !/^\d{1,12}$/.test(accountIdRaw)) {
    throw new Error(
      'Invalid configuration: accountId must be 1–12 decimal digits. ' +
        `Received: "${accountIdRaw}"`,
    );
  }
  // Optional: the Events API URL carries no account ID, so this is for display and deploy commands only
  const accountId = accountIdRaw;

  // --- tiers: config file only (no env var / CLI flag equivalent exists) ---
  // Fail closed on tiers-under-local BEFORE validating tier shape, so the
  // mode conflict is always the reported error even for a malformed array.
  const rawTiers: readonly unknown[] | undefined =
    Array.isArray(file.tiers) && !loadOptions.ignoreTiers ? file.tiers : undefined;
  let resolvedTiers: readonly ResolvedTier[];
  if (rawTiers !== undefined) {
    if (mode === 'local') {
      throw new Error(
        `Config at ${configFilePath} defines a "tiers" array but mode='local'. ` +
          'Multi-tier telemetry routing fans out the cloud export path, so it requires ' +
          "mode='cloud' or mode='both'. Remove the tiers array for local-only use, or set the mode.",
      );
    }
    try {
      resolvedTiers = validateTiers(rawTiers, {
        resolveLicenseKey: skipCommand
          ? undefined
          : (tier, argv) => resolveSecretCommand('licenseKey', argv, undefined, tier),
      });
    } catch (err) {
      if (err instanceof SecretCommandError) throw new CloudSecretCommandError(err, mode);
      throw err;
    }
    // A tier whose key was never read has no usable destination, so none are
    // reported; the caller asked not to run helpers.
    if (
      skipCommand &&
      resolvedTiers.some((t) => t.destination.type === 'nr' && t.destination.licenseKey === '')
    ) {
      resolvedTiers = [];
    }
  } else if (mode !== 'local' && licenseKey !== undefined) {
    // Implicit single tier — byte-identical to the existing single-tier default.
    resolvedTiers = [
      {
        name: DEFAULT_TIER_NAME,
        destination: { type: 'nr', licenseKey, ...(accountId !== undefined && { accountId }) },
        eventTypes: [WILDCARD_EVENT_TYPE],
      },
    ];
  } else {
    resolvedTiers = [];
  }

  // --- Build config with priority: CLI > env > file > defaults ---
  const storagePath =
    process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ??
    (typeof file.storagePath === 'string' ? file.storagePath : DEFAULT_STORAGE_PATH);

  // highSecurity must be resolved before recordContent so it can override it
  const highSecurity = envBool(
    'NEW_RELIC_AI_HIGH_SECURITY',
    typeof file.highSecurity === 'boolean' ? file.highSecurity : false,
  );

  const rawProjectId =
    process.env.NEW_RELIC_AI_PROJECT_ID ??
    (typeof file.projectId === 'string' ? file.projectId : inferProjectId());
  const resolvedProjectId = sanitizeOrgField(
    rawProjectId === null ? null : redactIdentifier(rawProjectId),
  );

  // Dedicated opt-out, independent of projectId's — repo_url can carry an
  // internal git host that org/repo alone doesn't, so it gets its own toggle
  // rather than riding along on projectId's. Defaults on; the setup wizard
  // prompts for it explicitly (see setup-wizard.ts) so sending it is an
  // informed choice, not a silent default.
  const repoUrlEnabled = envBool(
    'NEW_RELIC_AI_REPO_URL_ENABLED',
    typeof file.repoUrlEnabled === 'boolean' ? file.repoUrlEnabled : true,
  );

  // Credential redaction applies uniformly regardless of source — an
  // explicit override (env var or config file) can carry embedded
  // credentials just as easily as an inferred git remote (e.g. a URL
  // copy-pasted from an authenticated `git remote -v`).
  const rawRepoUrl =
    process.env.NEW_RELIC_AI_REPO_URL ??
    (typeof file.repoUrl === 'string' ? file.repoUrl : getGitRemoteUrl());
  // stripRemoteCredentials drops URL userinfo and query strings;
  // redactIdentifier then catches any token elsewhere in the value.
  const strippedRepoUrl = stripRemoteCredentials(rawRepoUrl);
  const resolvedRepoUrl = sanitizeOrgField(
    strippedRepoUrl === null ? null : redactIdentifier(strippedRepoUrl),
  );

  const resolvedCompanionMode = resolveCompanionMode(
    process.env,
    typeof file.companionMode === 'boolean' ? file.companionMode : undefined,
  );
  logger.info('Companion mode resolved', {
    value: resolvedCompanionMode.value,
    source: resolvedCompanionMode.source,
  });

  const nrApiKeySecret = resolveSecret(
    'nrApiKey',
    {
      env: process.env.NEW_RELIC_API_KEY,
      command: mode === 'local' ? undefined : file.nrApiKeyCommand,
      file: typeof file.nrApiKey === 'string' ? file.nrApiKey : undefined,
    },
    { optional: true, skipCommand },
  );
  const digestWebhookUrlSecret = resolveSecret(
    'digestWebhookUrl',
    {
      env: process.env.NEW_RELIC_AI_DIGEST_WEBHOOK_URL,
      command: file.digestWebhookUrlCommand,
      file: typeof file.digestWebhookUrl === 'string' ? file.digestWebhookUrl : undefined,
    },
    { optional: true, skipCommand },
  );

  const config: McpServerConfig = {
    licenseKey,
    accountId,

    secretSources: {
      licenseKey: licenseKeySecret.source,
      nrApiKey: nrApiKeySecret.source,
      digestWebhookUrl: digestWebhookUrlSecret.source,
    },

    configVersion:
      typeof file.configVersion === 'number' ? file.configVersion : CURRENT_CONFIG_VERSION,

    appName:
      process.env.NEW_RELIC_AI_MCP_APP_NAME ??
      (typeof file.appName === 'string' ? file.appName : 'preflight'),

    model:
      process.env.NEW_RELIC_AI_MODEL ??
      (typeof file.model === 'string' ? file.model : 'claude-sonnet-4-6'),

    developer: normalizeDeveloperName(
      process.env.NEW_RELIC_AI_MCP_DEVELOPER ??
        (typeof file.developer === 'string' ? file.developer : inferDeveloper()),
    ),

    teamId: sanitizeOrgField(
      process.env.NEW_RELIC_AI_TEAM_ID ?? (typeof file.teamId === 'string' ? file.teamId : null),
    ),

    projectId: resolvedProjectId,

    repoUrlEnabled,

    repoUrl: repoUrlEnabled ? resolvedRepoUrl : null,

    orgId: sanitizeOrgField(
      process.env.NEW_RELIC_AI_ORG_ID ?? (typeof file.orgId === 'string' ? file.orgId : null),
    ),

    enabled: envBool(
      'NEW_RELIC_AI_MCP_ENABLED',
      typeof file.enabled === 'boolean' ? file.enabled : true,
    ),

    highSecurity,

    recordContent: resolveRecordContent(
      highSecurity,
      envBool(
        'NEW_RELIC_AI_MCP_RECORD_CONTENT',
        typeof file.recordContent === 'boolean' ? file.recordContent : false,
      ),
    ),

    pricingRefresh: highSecurity
      ? false
      : envBool(
          'NEW_RELIC_AI_PRICING_REFRESH',
          typeof file.pricingRefresh === 'boolean' ? file.pricingRefresh : true,
        ),

    experimentalArtifacts: highSecurity
      ? false
      : envBool(
          'NEW_RELIC_AI_EXPERIMENTAL_ARTIFACTS',
          typeof file.experimentalArtifacts === 'boolean' ? file.experimentalArtifacts : false,
        ),

    companionMode: resolvedCompanionMode.value,
    companionModeSource: resolvedCompanionMode.source,

    allowHeadlessInstall: highSecurity
      ? false
      : envBool(
          'NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL',
          typeof file.allowHeadlessInstall === 'boolean' ? file.allowHeadlessInstall : false,
        ),

    ...(typeof file.usageReports === 'boolean' && { usageReports: file.usageReports }),

    redactionPatterns: DEFAULT_REDACTION_PATTERNS,

    hookBufferPath:
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH ??
      (typeof file.hookBufferPath === 'string'
        ? file.hookBufferPath
        : resolve(storagePath, 'buffer.jsonl')),

    storagePath,

    harvestIntervalMs: {
      events: envInt(
        'NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS',
        typeof file.harvestEventsMs === 'number' ? file.harvestEventsMs : 5000,
        { min: 100, max: 3_600_000 },
      ),
      metrics: envInt(
        'NEW_RELIC_AI_MCP_HARVEST_METRICS_MS',
        typeof file.harvestMetricsMs === 'number' ? file.harvestMetricsMs : 60000,
        { min: 100, max: 3_600_000 },
      ),
    },

    sessionBudgetUsd: (() => {
      const raw = process.env.NEW_RELIC_AI_SESSION_BUDGET_USD;
      if (raw !== undefined && raw !== '') {
        const v = parseFloat(raw);
        if (Number.isFinite(v) && v > 0) return v;
      }
      if (typeof file.sessionBudgetUsd !== 'number') return null;
      return validateFilePositiveNumber(file.sessionBudgetUsd, 'sessionBudgetUsd')
        ? file.sessionBudgetUsd
        : null;
    })(),

    dailyBudgetUsd: (() => {
      const raw = process.env.NEW_RELIC_AI_DAILY_BUDGET_USD;
      if (raw !== undefined && raw !== '') {
        const v = parseFloat(raw);
        if (Number.isFinite(v) && v > 0) return v;
      }
      if (typeof file.dailyBudgetUsd !== 'number') return null;
      return validateFilePositiveNumber(file.dailyBudgetUsd, 'dailyBudgetUsd')
        ? file.dailyBudgetUsd
        : null;
    })(),

    weeklyBudgetUsd: (() => {
      const raw = process.env.NEW_RELIC_AI_WEEKLY_BUDGET_USD;
      if (raw !== undefined && raw !== '') {
        const v = parseFloat(raw);
        if (Number.isFinite(v) && v > 0) return v;
      }
      if (typeof file.weeklyBudgetUsd !== 'number') return null;
      return validateFilePositiveNumber(file.weeklyBudgetUsd, 'weeklyBudgetUsd')
        ? file.weeklyBudgetUsd
        : null;
    })(),

    // clampNumber wraps the whole expression, not just envInt's own bounds
    // param, because cliOptions?.port short-circuits envInt (and its
    // clamping) entirely when a CLI value is supplied.
    port: clampNumber(
      cliOptions?.port ??
        envInt('NEW_RELIC_AI_MCP_PORT', typeof file.port === 'number' ? file.port : 9847, {
          min: 1,
          max: 65535,
        }),
      { min: 1, max: 65535 },
    ),

    logLevel: resolveConfiguredLogLevel(cliOptions?.logLevel, file.logLevel),

    collectorHost: resolveCollectorHost(
      licenseKey,
      process.env.NEW_RELIC_HOST ??
        (typeof file.collectorHost === 'string' ? file.collectorHost : null),
    ),

    proxyUpstreams: parseProxyUpstreams(
      process.env.NEW_RELIC_AI_MCP_PROXY_UPSTREAMS,
      file.proxyUpstreams,
    ),

    nrApiKey: nrApiKeySecret.value ?? null,

    customPricingFile:
      process.env.NEW_RELIC_AI_CUSTOM_PRICING_FILE ??
      (typeof file.customPricingFile === 'string' ? file.customPricingFile : null),

    costRateMultiplier: (() => {
      const raw = process.env.NEW_RELIC_AI_COST_RATE_MULTIPLIER;
      if (raw !== undefined && raw !== '') {
        const v = parseFloat(raw);
        if (Number.isFinite(v) && v > 0 && v <= 1) return v;
      }
      if (typeof file.costRateMultiplier !== 'number') return null;
      return validateFileRatio(file.costRateMultiplier, 'costRateMultiplier')
        ? file.costRateMultiplier
        : null;
    })(),

    dataResidencyPremium: envBool(
      'NEW_RELIC_AI_DATA_RESIDENCY_PREMIUM',
      typeof file.dataResidencyPremium === 'boolean' ? file.dataResidencyPremium : false,
    ),

    digestWebhookUrl: digestWebhookUrlSecret.value ?? null,

    retainSessionsDays: resolveRetainSessionsDays(file),

    mode,
    tiers: resolvedTiers,

    // The 8 OTLP-related fields are grouped here (matching the dashboard/alerts
    // nesting precedent). Each still accepts the legacy flat top-level key for
    // backward compatibility — pickOtlpValue() prefers the nested `otlp.X`
    // value and records which legacy keys were actually consulted so exactly
    // those can be named in a single deprecation warning below.
    otlp: (() => {
      const fileOtlp = file.otlp ?? {};
      const usedLegacyOtlpKeys: string[] = [];

      const endpoint =
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
        pickOtlpValue(
          typeof fileOtlp.endpoint === 'string' ? fileOtlp.endpoint : undefined,
          typeof file.otlpEndpoint === 'string' ? file.otlpEndpoint : undefined,
          'otlpEndpoint',
          usedLegacyOtlpKeys,
        ) ??
        null;

      const headers = (() => {
        const envValue = process.env.OTEL_EXPORTER_OTLP_HEADERS;
        if (envValue) return parseOtlpHeaders(envValue);
        return (
          pickOtlpValue(
            typeof fileOtlp.headers === 'object' && fileOtlp.headers !== null
              ? (fileOtlp.headers as Record<string, string>)
              : undefined,
            typeof file.otlpHeaders === 'object' && file.otlpHeaders !== null
              ? (file.otlpHeaders as Record<string, string>)
              : undefined,
            'otlpHeaders',
            usedLegacyOtlpKeys,
          ) ?? {}
        );
      })();

      const transportValue =
        process.env.NEW_RELIC_AI_TRANSPORT === 'otlp'
          ? 'otlp'
          : process.env.NEW_RELIC_AI_TRANSPORT === 'both'
            ? 'both'
            : (pickOtlpValue(
                fileOtlp.transport === 'otlp' || fileOtlp.transport === 'both'
                  ? fileOtlp.transport
                  : undefined,
                file.transport === 'otlp' || file.transport === 'both' ? file.transport : undefined,
                'transport',
                usedLegacyOtlpKeys,
              ) ?? 'nr-events-api');

      const receiverEnabled = envBool(
        'NR_AI_OTLP_RECEIVER_ENABLED',
        pickOtlpValue(
          typeof fileOtlp.receiverEnabled === 'boolean' ? fileOtlp.receiverEnabled : undefined,
          typeof file.otlpReceiverEnabled === 'boolean' ? file.otlpReceiverEnabled : undefined,
          'otlpReceiverEnabled',
          usedLegacyOtlpKeys,
        ) ?? false,
      );

      const receiverPort = envInt(
        'NR_AI_OTLP_RECEIVER_PORT',
        pickOtlpValue(
          typeof fileOtlp.receiverPort === 'number' ? fileOtlp.receiverPort : undefined,
          typeof file.otlpReceiverPort === 'number' ? file.otlpReceiverPort : undefined,
          'otlpReceiverPort',
          usedLegacyOtlpKeys,
        ) ?? 4318,
        { min: 1, max: 65535 },
      );

      const receiverBindAddress = (() => {
        const envVal = process.env.NR_AI_OTLP_RECEIVER_BIND_ADDRESS;
        if (envVal !== undefined && envVal !== '') return envVal;
        return (
          pickOtlpValue(
            typeof fileOtlp.receiverBindAddress === 'string' && fileOtlp.receiverBindAddress !== ''
              ? fileOtlp.receiverBindAddress
              : undefined,
            typeof file.otlpReceiverBindAddress === 'string' && file.otlpReceiverBindAddress !== ''
              ? file.otlpReceiverBindAddress
              : undefined,
            'otlpReceiverBindAddress',
            usedLegacyOtlpKeys,
          ) ?? '127.0.0.1'
        );
      })();

      const forwardEndpoint = (() => {
        const envVal = process.env.NR_AI_OTLP_FORWARD_ENDPOINT;
        // Default to the NR OTLP endpoint only when not in local mode. Local users
        // may still set the value explicitly via env or config file (e.g. to point
        // at a self-hosted collector); we just don't synthesize a NR default for them.
        const defaultEndpoint =
          mode !== 'local' && licenseKey !== undefined ? 'https://otlp.nr-data.net' : null;
        const fileValue = pickOtlpValue(
          typeof fileOtlp.forwardEndpoint === 'string' ? fileOtlp.forwardEndpoint : undefined,
          typeof file.otlpForwardEndpoint === 'string' ? file.otlpForwardEndpoint : undefined,
          'otlpForwardEndpoint',
          usedLegacyOtlpKeys,
        );
        const endpoint =
          envVal !== undefined
            ? envVal || null
            : fileValue !== undefined
              ? fileValue || null
              : defaultEndpoint;
        if (endpoint === null) return null;
        try {
          const url = new URL(endpoint);
          if (url.protocol === 'https:') return endpoint;
          if (url.protocol === 'http:') {
            logger.warn(
              'OTLP forward endpoint uses http:// instead of https:// — TLS not enabled',
              { endpoint },
            );
            return endpoint;
          }
          logger.warn('OTLP forward endpoint has unexpected protocol', {
            endpoint,
            protocol: url.protocol,
          });
          return endpoint;
        } catch (_err) {
          logger.error('OTLP forward endpoint is not a valid URL', { endpoint });
          return null;
        }
      })();

      const forwardHeaders = (() => {
        const envValue = process.env.NR_AI_OTLP_FORWARD_HEADERS;
        if (envValue !== undefined) return parseOtlpHeaders(envValue);
        const fileValue = pickOtlpValue(
          typeof fileOtlp.forwardHeaders === 'object' && fileOtlp.forwardHeaders !== null
            ? (fileOtlp.forwardHeaders as Record<string, string>)
            : undefined,
          typeof file.otlpForwardHeaders === 'object' && file.otlpForwardHeaders !== null
            ? (file.otlpForwardHeaders as Record<string, string>)
            : undefined,
          'otlpForwardHeaders',
          usedLegacyOtlpKeys,
        );
        if (fileValue !== undefined) return fileValue;
        // Don't synthesize a NR api-key header default in local mode — the licenseKey
        // may be present in the env from another tool, and we must not leak it to a
        // forward target the user didn't explicitly configure.
        return mode !== 'local' && licenseKey !== undefined ? { 'api-key': licenseKey } : {};
      })();

      if (usedLegacyOtlpKeys.length > 0) {
        logger.warn(
          'Config file uses deprecated flat OTLP fields — move these under a nested "otlp" object',
          // Field name deliberately avoids "key"/"keys" — the logger's redact()
          // treats any key-shaped property name as secret-bearing and would
          // replace the whole array with '***' (see SECRET_KEY_RE).
          { legacyFieldNames: usedLegacyOtlpKeys, path: configFilePath },
        );
      }

      return {
        endpoint,
        headers,
        transport: transportValue,
        receiverEnabled,
        receiverPort,
        receiverBindAddress,
        forwardEndpoint,
        forwardHeaders,
      };
    })(),

    personalAlertThresholds: (() => {
      const fileThresholds = file.alerts?.personal;
      if (typeof fileThresholds !== 'object' || fileThresholds === null) {
        return DEFAULT_PERSONAL_THRESHOLDS;
      }
      const t = fileThresholds;
      return {
        dailyCostUsd:
          typeof t.dailyCostUsd === 'number'
            ? t.dailyCostUsd
            : DEFAULT_PERSONAL_THRESHOLDS.dailyCostUsd,
        sessionCostUsd:
          typeof t.sessionCostUsd === 'number'
            ? t.sessionCostUsd
            : DEFAULT_PERSONAL_THRESHOLDS.sessionCostUsd,
        efficiencyScoreMin:
          typeof t.efficiencyScoreMin === 'number'
            ? t.efficiencyScoreMin
            : DEFAULT_PERSONAL_THRESHOLDS.efficiencyScoreMin,
        stuckLoopCountMax:
          typeof t.stuckLoopCountMax === 'number'
            ? t.stuckLoopCountMax
            : DEFAULT_PERSONAL_THRESHOLDS.stuckLoopCountMax,
        antiPatternCountMax:
          typeof t.antiPatternCountMax === 'number'
            ? t.antiPatternCountMax
            : DEFAULT_PERSONAL_THRESHOLDS.antiPatternCountMax,
      };
    })(),

    dashboard: (() => {
      const dashboardFile = (file.dashboard ?? {}) as {
        port?: number;
        host?: string;
        openOnStart?: boolean;
      };
      const dashboardPortRaw = process.env.NR_AI_DASHBOARD_PORT
        ? parseInt(process.env.NR_AI_DASHBOARD_PORT, 10)
        : dashboardFile.port;
      // Allow port 0 — Node's server.listen(0) assigns an OS-ephemeral port,
      // which is essential for parallel test runs and useful when the user
      // wants to avoid hard-coding a port. Negative or out-of-range values
      // still fall back to the default 7777.
      const dashboardPort =
        Number.isFinite(dashboardPortRaw) && dashboardPortRaw! >= 0 && dashboardPortRaw! <= 65535
          ? dashboardPortRaw!
          : 7777;
      const requestedHost = process.env.NR_AI_DASHBOARD_HOST ?? dashboardFile.host ?? '127.0.0.1';
      let dashboardHost = '127.0.0.1';
      if (requestedHost !== '127.0.0.1' && requestedHost !== 'localhost') {
        logger.warn(
          `dashboard.host '${requestedHost}' is non-loopback; v1 only supports loopback. Forcing 127.0.0.1.`,
        );
      } else {
        dashboardHost = requestedHost === 'localhost' ? '127.0.0.1' : requestedHost;
      }
      const dashboardOpenOnStart = envBool(
        'NR_AI_DASHBOARD_OPEN',
        dashboardFile.openOnStart === true,
      );
      return {
        port: dashboardPort,
        host: dashboardHost,
        openOnStart: dashboardOpenOnStart,
      };
    })(),

    homelabServerUrl:
      process.env.NEW_RELIC_AI_HOMELAB_URL ??
      (typeof file.homelabServerUrl === 'string' ? file.homelabServerUrl : null),

    homelabToken:
      process.env.NEW_RELIC_AI_HOMELAB_TOKEN ??
      (typeof file.homelabToken === 'string' ? file.homelabToken : null),

    homelabServer: {
      port: envInt(
        'NEW_RELIC_AI_HOMELAB_SERVER_PORT',
        typeof (file.homelabServer as Record<string, unknown>)?.port === 'number'
          ? ((file.homelabServer as Record<string, unknown>).port as number)
          : 7777,
        { min: 1, max: 65535 },
      ),
      bindAddress: (() => {
        const envVal = process.env.NEW_RELIC_AI_HOMELAB_BIND_ADDRESS;
        if (envVal !== undefined && envVal !== '') return envVal;
        const fileServer = file.homelabServer as Record<string, unknown>;
        if (typeof fileServer?.bindAddress === 'string' && fileServer.bindAddress !== '') {
          return fileServer.bindAddress;
        }
        return '0.0.0.0';
      })(),
    },

    platformTarget: file.platformTarget as PlatformTarget | undefined,

    alerts: (() => {
      // The alerts config is a separate top-level block from
      // `personalAlertThresholds` (above) — they share the `alerts` key in
      // the file schema for backwards compatibility, but expose different
      // fields. `enabled` defaults to true outside of cloud-only mode.
      const alertsFile = file.alerts ?? {};
      const fileEnabled = typeof alertsFile.enabled === 'boolean' ? alertsFile.enabled : undefined;
      const fileInterval =
        typeof alertsFile.evaluationIntervalSeconds === 'number'
          ? alertsFile.evaluationIntervalSeconds
          : undefined;
      const fileOsNotifications =
        typeof alertsFile.osNotifications === 'boolean' ? alertsFile.osNotifications : undefined;
      const fileLogRetention =
        typeof alertsFile.logRetentionMb === 'number' ? alertsFile.logRetentionMb : undefined;
      const fileRulesPath =
        typeof alertsFile.rulesPath === 'string' ? alertsFile.rulesPath : undefined;

      const enabledDefault = mode !== 'cloud';
      const enabled = envBool('NR_AI_ALERTS_ENABLED', fileEnabled ?? enabledDefault);

      const intervalSeconds = envInt('NR_AI_ALERTS_INTERVAL_SECONDS', fileInterval ?? 30, {
        min: 5,
        max: 300,
      });

      const osNotifications = envBool(
        'NR_AI_ALERTS_OS_NOTIFICATIONS',
        fileOsNotifications ?? false,
      );

      const logRetentionMb = envInt('NR_AI_ALERTS_LOG_RETENTION_MB', fileLogRetention ?? 10, {
        min: 1,
        max: 1024,
      });

      const envRulesPath = process.env.NR_AI_ALERTS_RULES_PATH;
      const rawRulesPath =
        envRulesPath !== undefined && envRulesPath !== ''
          ? envRulesPath
          : (fileRulesPath ?? resolve(storagePath, 'alerts', 'rules.json'));
      // Defensive validation: rulesPath is read from user config, so reject
      // values that don't end in .json or that resolve outside storagePath.
      // Prevents accidental fs.watch handles on system files like /etc/hosts
      // or path-traversal probes via env-var injection. The default path is
      // always permitted.
      const rulesPath = validateRulesPath(rawRulesPath, storagePath);

      return {
        enabled,
        evaluationIntervalSeconds: intervalSeconds,
        osNotifications,
        logRetentionMb,
        rulesPath,
      };
    })(),
  };

  if (config.homelabServerUrl && !config.homelabToken) {
    throw new Error(
      'homelabServerUrl is set but homelabToken is missing. Set NEW_RELIC_AI_HOMELAB_TOKEN.',
    );
  }

  if (config.homelabServerUrl) {
    let parsedHomelabUrl: URL;
    try {
      parsedHomelabUrl = new URL(config.homelabServerUrl);
    } catch {
      throw new Error(`homelabServerUrl is not a valid URL: "${config.homelabServerUrl}"`);
    }
    if (parsedHomelabUrl.protocol !== 'http:' && parsedHomelabUrl.protocol !== 'https:') {
      throw new Error(
        `homelabServerUrl must use http: or https:. Got: "${parsedHomelabUrl.protocol}"`,
      );
    }
  }

  logger.debug('Configuration loaded', {
    appName: config.appName,
    developer: config.developer,
    teamId: config.teamId,
    projectId: config.projectId,
    orgId: config.orgId,
    enabled: config.enabled,
    highSecurity: config.highSecurity,
    recordContent: config.recordContent,
    storagePath: config.storagePath,
    port: config.port,
    collectorHost: config.collectorHost ?? 'us (default)',
    sessionBudgetUsd: config.sessionBudgetUsd,
    dailyBudgetUsd: config.dailyBudgetUsd,
    weeklyBudgetUsd: config.weeklyBudgetUsd,
  });

  return Object.freeze(config);
}

// ---------------------------------------------------------------------------
// Config file validation (used by `preflight validate` CLI command)
// ---------------------------------------------------------------------------

export interface ConfigValidationResult {
  readonly filePath: string;
  readonly fileExists: boolean;
  /** True when the file existed but could not be read or parsed as a JSON object. */
  readonly malformed: boolean;
  /** The `mode` field from the parsed config, if the file was parseable. */
  readonly mode?: string;
  /** The `storagePath` field from the parsed config, if present and a string. */
  readonly storagePath?: string;
  /** The `companionMode` field from the parsed config, if present and a boolean. */
  readonly companionMode?: boolean;
  /** True when a non-blank licenseKey or a licenseKeyCommand is present in the parsed config. Raw value is intentionally not exposed. */
  readonly hasLicenseKey: boolean;
  /** Fatal problems that will prevent the MCP server from starting. */
  readonly errors: readonly string[];
  /** Non-fatal problems that may cause settings to be silently ignored. */
  readonly warnings: readonly string[];
}

/**
 * Validate a config file and return structured results — no throws, no logging.
 * The CLI `validate` command uses this to surface issues in human-readable form
 * before the user attempts to start the MCP server.
 */
export function validateConfigFile(filePath: string): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!existsSync(filePath)) {
    return {
      filePath,
      fileExists: false,
      malformed: false,
      hasLicenseKey: false,
      errors,
      warnings,
    };
  }

  // Read and parse the file
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    errors.push(`Could not read file: ${err instanceof Error ? err.message : String(err)}`);
    return { filePath, fileExists: true, malformed: true, hasLicenseKey: false, errors, warnings };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    return { filePath, fileExists: true, malformed: true, hasLicenseKey: false, errors, warnings };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    errors.push('Config must be a JSON object, not an array or primitive value');
    return { filePath, fileExists: true, malformed: true, hasLicenseKey: false, errors, warnings };
  }

  // Zod type/value errors
  const validation = ConfigFileSchema.safeParse(parsed);
  if (!validation.success) {
    for (const issue of validation.error.issues) {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
      errors.push(`${path}: ${issue.message}`);
    }
  }

  // Unknown key detection with "did you mean" suggestions
  const file = parsed as Record<string, unknown>;

  const knownTopKeys = new Set(Object.keys(ConfigFileSchema.shape));
  for (const key of Object.keys(file)) {
    if (!knownTopKeys.has(key)) {
      const suggestion = findSuggestion(key, knownTopKeys);
      warnings.push(
        `Unknown key "${key}"${suggestion ? ` — did you mean "${suggestion}"?` : ' — not a recognized config field'}`,
      );
    }
  }

  const knownAlertsKeys = new Set([
    'personal',
    'enabled',
    'evaluationIntervalSeconds',
    'osNotifications',
    'logRetentionMb',
    'rulesPath',
  ]);
  const knownAlertsPersonalKeys = new Set([
    'dailyCostUsd',
    'sessionCostUsd',
    'efficiencyScoreMin',
    'stuckLoopCountMax',
    'antiPatternCountMax',
  ]);
  const knownDashboardKeys = new Set(['port', 'host', 'openOnStart']);

  if (file.alerts && typeof file.alerts === 'object' && !Array.isArray(file.alerts)) {
    const alerts = file.alerts as Record<string, unknown>;
    for (const key of Object.keys(alerts)) {
      if (!knownAlertsKeys.has(key)) {
        const suggestion = findSuggestion(key, knownAlertsKeys);
        warnings.push(
          `Unknown key "alerts.${key}"${suggestion ? ` — did you mean "alerts.${suggestion}"?` : ''}`,
        );
      }
    }
    if (alerts.personal && typeof alerts.personal === 'object' && !Array.isArray(alerts.personal)) {
      const personal = alerts.personal as Record<string, unknown>;
      for (const key of Object.keys(personal)) {
        if (!knownAlertsPersonalKeys.has(key)) {
          const suggestion = findSuggestion(key, knownAlertsPersonalKeys);
          warnings.push(
            `Unknown key "alerts.personal.${key}"${suggestion ? ` — did you mean "alerts.personal.${suggestion}"?` : ''}`,
          );
        }
      }
    }
  }

  if (file.dashboard && typeof file.dashboard === 'object' && !Array.isArray(file.dashboard)) {
    const dashboard = file.dashboard as Record<string, unknown>;
    for (const key of Object.keys(dashboard)) {
      if (!knownDashboardKeys.has(key)) {
        const suggestion = findSuggestion(key, knownDashboardKeys);
        warnings.push(
          `Unknown key "dashboard.${key}"${suggestion ? ` — did you mean "dashboard.${suggestion}"?` : ''}`,
        );
      }
    }
  }

  const keyCommands: Array<[string, unknown]> = [['licenseKeyCommand', file.licenseKeyCommand]];
  if (Array.isArray(file.tiers)) {
    file.tiers.forEach((tier: unknown, i) => {
      const destination = (tier as { destination?: { licenseKeyCommand?: unknown } } | null)
        ?.destination;
      keyCommands.push([
        `tiers[${i}].destination.licenseKeyCommand`,
        destination?.licenseKeyCommand,
      ]);
    });
  }
  for (const [path, command] of keyCommands) {
    if (Array.isArray(command) && !(typeof command[0] === 'string' && isAbsolute(command[0]))) {
      errors.push(`${path}: the first array element must be an absolute path to the executable`);
    }
  }

  return {
    filePath,
    fileExists: true,
    malformed: false,
    mode: typeof file.mode === 'string' ? file.mode : undefined,
    storagePath: typeof file.storagePath === 'string' ? file.storagePath : undefined,
    companionMode: typeof file.companionMode === 'boolean' ? file.companionMode : undefined,
    hasLicenseKey:
      (typeof file.licenseKey === 'string' && file.licenseKey.trim().length > 0) ||
      Array.isArray(file.licenseKeyCommand),
    errors,
    warnings,
  };
}

/** Return a suggestion from known keys if the unknown key is a case-insensitive
 *  match or a single-character edit away (insertion, deletion, or substitution). */
function findSuggestion(unknown: string, knownKeys: Set<string>): string | null {
  const lower = unknown.toLowerCase();
  // Exact case-insensitive match — covers the most common typo (e.g. licensekey → licenseKey)
  for (const k of knownKeys) {
    if (k.toLowerCase() === lower) return k;
  }
  // Single-character difference (insertion, deletion, or substitution)
  for (const k of knownKeys) {
    if (editDistance(unknown, k) <= 1) return k;
  }
  return null;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

const MAX_REDACT_LEN = 1_048_576; // 1 MB

/**
 * A copy of `value` with every string in it, however deeply nested in arrays and plain objects,
 * run through redactSensitive(). Buffers, 64-bit integers and other class instances pass through.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function redactStringValues<T>(
  value: T,
  redactor: (text: string) => string = redactSensitive,
): T {
  if (typeof value === 'string') return redactor(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactStringValues(item, redactor)) as T;
  if (isPlainObject(value)) {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      redacted[key] = redactStringValues(item, redactor);
    }
    return redacted as T;
  }
  return value;
}

/** Attributes that were redacted once at config load with redactIdentifier(), which keeps a word like `highs_`. */
const IDENTIFIER_ATTRIBUTES = ['project_id', 'repo_url'] as const;

/**
 * A copy of an event, metric or log attribute set with every string redacted for token shapes. A
 * name or an id is not free text, so the argument rules that clip words such as `secret:scan` do
 * not apply. project_id and repo_url use redactIdentifier(), as they did when they were set.
 */
export function redactAttributes<T extends Record<string, unknown>>(attributes: T): T {
  const redacted = redactStringValues(attributes, redactTokens);
  const result: Record<string, unknown> = redacted;
  for (const key of IDENTIFIER_ATTRIBUTES) {
    const value = attributes[key];
    if (typeof value === 'string') result[key] = redactIdentifier(value);
  }
  return redacted;
}

export function redactSensitive(value: string, patterns?: readonly RegExp[]): string {
  if (typeof value !== 'string') return String(value ?? '');
  let result = value.length > MAX_REDACT_LEN ? cutAtWord(value, MAX_REDACT_LEN) : value;
  if (patterns === undefined) return redactSecrets(result);
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

const WORD_CHAR_RE = /[A-Za-z0-9]/;

/**
 * redactSensitive() for identifiers (project_id, repo_url, repo names), which
 * carry a token only as a whole path segment or a segment's prefix. A match that
 * starts right after a letter or digit is part of an ordinary name
 * (`acme/risk-assessment-…` holds `sk-assessment-…`) and is left alone. The scan
 * resumes one character later, so a token further into that span
 * (`acme/risk-ghp_…`) is still caught.
 *
 * Free-form content keeps redactSensitive()'s plain matching: there a token
 * routinely follows a letter or digit, after a JSON escape (`\nghp_…`), an ANSI
 * colour code (`ESC[32m`) or `%3A`.
 */
export function redactIdentifier(value: string): string {
  return redactSecrets(value, (text, index) => index === 0 || !WORD_CHAR_RE.test(text[index - 1]));
}
