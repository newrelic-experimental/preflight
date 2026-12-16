/**
 * Multi-tier telemetry routing — shared types, the event-type inventory, and
 * the sensitivity categorization that `validateTiers()` warns against.
 */

import { resolve } from 'node:path';

import { createLogger } from '../core/index.js';
import { resolveRegion } from '../core/transport/http-client.js';

const logger = createLogger('tier-types');

/**
 * Every `eventType` string `NrIngestManager` can emit today.
 *
 * When a new event type is added to `nr-ingest.ts` (or to the
 * `auditRecordToNrEvent` serializer in `src/security/`), add it here AND to
 * `EVENT_TYPE_SENSITIVITY` below — `EVENT_TYPE_SENSITIVITY`'s
 * `Record<KnownEventType, ...>` type makes the second half a compile error if
 * you forget. An event type missing from this list is not silently dropped:
 * `TierRouter` still delivers it to every wildcard (`['*']`) tier, but it cannot
 * be named explicitly in a tier's `eventTypes` array (`validateTiers()` rejects
 * unknown names).
 */
export const KNOWN_EVENT_TYPES = [
  'AiToolCall',
  'AiMcpToolCall',
  'AiProxyRequest',
  'AiCodingTask',
  'AiWorkflowRun',
  'AiSubagentTurn',
  'AiObservabilityHealth',
  'AiAntiPattern',
  'AiRetryAlert',
  'AiTurnCost',
  'AiSkillRun',
  'AiWorkUnit',
  'AiSkillRunSummary',
  'AiSkillRunNote',
  'AiContextSnapshot',
  'AiBudgetWarning',
  'AiAuditEvent',
] as const;

const RETIRED_EVENT_TYPES: ReadonlySet<string> = new Set(['SecurityAlert']);

export type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];

/**
 * `safe-shared` — aggregated counts/durations/costs only; no raw file paths,
 * commands, or user-authored text.
 * `personal-only` — carries raw or lightly-redacted per-call detail (bash
 * commands, file paths, agent descriptions, audit-trail specifics).
 */
export type EventSensitivity = 'safe-shared' | 'personal-only';

export const EVENT_TYPE_SENSITIVITY: Readonly<Record<KnownEventType, EventSensitivity>> = {
  AiProxyRequest: 'safe-shared',
  AiCodingTask: 'safe-shared',
  AiSubagentTurn: 'safe-shared',
  AiRetryAlert: 'safe-shared',
  AiTurnCost: 'safe-shared',
  AiSkillRun: 'safe-shared',
  AiWorkUnit: 'safe-shared',
  AiSkillRunSummary: 'safe-shared',
  AiContextSnapshot: 'safe-shared',
  AiBudgetWarning: 'safe-shared',
  AiObservabilityHealth: 'safe-shared',
  AiSkillRunNote: 'personal-only',
  AiToolCall: 'personal-only',
  AiMcpToolCall: 'personal-only',
  AiWorkflowRun: 'personal-only',
  AiAntiPattern: 'personal-only',
  AiAuditEvent: 'personal-only',
};

export const SAFE_SHARED_EVENT_TYPES: readonly KnownEventType[] = KNOWN_EVENT_TYPES.filter(
  (eventType) => EVENT_TYPE_SENSITIVITY[eventType] === 'safe-shared',
);

export const PERSONAL_ONLY_EVENT_TYPES: readonly KnownEventType[] = KNOWN_EVENT_TYPES.filter(
  (eventType) => EVENT_TYPE_SENSITIVITY[eventType] === 'personal-only',
);

/**
 * Name of the implicit tier synthesized when no `tiers` array is configured.
 * Also the one tier name `validateTiers()` does NOT warn about when it carries
 * `personal-only` event types — it is by definition the operator's own account.
 */
export const DEFAULT_TIER_NAME = 'default';

/** `eventTypes: ['*']` routes every event type, known or not, to a tier. */
export const WILDCARD_EVENT_TYPE = '*';

/**
 * Where one tier delivers. `nr` is a New Relic account (its own
 * `HarvestScheduler`); `local` is a directory on disk (its own
 * `TierLocalWriter`, JSONL append).
 */
export type TierDestination =
  | {
      readonly type: 'nr';
      readonly licenseKey: string;
      readonly accountId?: string;
      /** Region keyword or host for this tier. Unset falls back to the top-level `collectorHost`. */
      readonly collectorHost?: string;
    }
  | { readonly type: 'local'; readonly path: string };

/** A tier after `validateTiers()` has checked and normalized it. */
export interface ResolvedTier {
  readonly name: string;
  readonly destination: TierDestination;
  /** Either `['*']` or a de-duplicated list of `KNOWN_EVENT_TYPES` members. */
  readonly eventTypes: readonly string[];
  /**
   * Set only on an `nr` tier that asked for the aggregated Metric API gauges.
   * The primary tier always carries them, so the flag is redundant there.
   */
  readonly metrics?: true;
  /**
   * Set only on an `nr` tier that opted out of the NR Logs API audit entries
   * (tool names, file paths, commands). Only the primary tier ever receives
   * them, so the flag matters there and is a no-op on any other tier. Absent
   * means the default: the primary tier receives them.
   */
  readonly logs?: false;
}

/** Whether a tier receives the aggregated gauges: the primary tier always does, others by opt-in. */
export function carriesMetrics(tier: ResolvedTier, primaryName: string | null): boolean {
  return tier.destination.type === 'nr' && (tier.name === primaryName || tier.metrics === true);
}

/**
 * A tier as an operator sees it: where it delivers and which events it takes.
 * Carries no credentials, so it is safe to log and to return from tools.
 */
export interface TierSummary {
  readonly name: string;
  readonly type: 'nr' | 'local';
  /** The account ID configured for this `nr` tier. Display only: the license key selects the account. */
  readonly accountId?: string;
  /** The region this `nr` tier sends to: its own `collectorHost`, else the top-level one (an `eu01` top-level key counts as `eu`), else its own key's prefix. A literal host is shown as written. */
  readonly region?: string;
  /** The directory a `local` tier writes to. */
  readonly path?: string;
  /** Whether this tier carries OTLP, send-health and, unless it sets `logs: false`, the audit log entries. It always carries metrics too. */
  readonly primary: boolean;
  /** Whether this tier receives the aggregated Metric API gauges: the primary tier, or an `nr` tier with `metrics: true`. */
  readonly metrics: boolean;
  readonly eventTypes: readonly string[];
}

/** The primary tier is the first `nr` tier in array order, as in `NrIngestManager`. */
export function primaryTierName(tiers: readonly ResolvedTier[]): string | null {
  return tiers.find((t) => t.destination.type === 'nr')?.name ?? null;
}

/** The `collectorHost` an `nr` tier sends with: its own, else the top-level one. */
export function effectiveCollectorHost(
  destination: Extract<TierDestination, { type: 'nr' }>,
  topLevelCollectorHost: string | null | undefined,
): string | null {
  return destination.collectorHost ?? topLevelCollectorHost ?? null;
}

function tierRegion(
  destination: Extract<TierDestination, { type: 'nr' }>,
  topLevelCollectorHost: string | null | undefined,
): string {
  const host = effectiveCollectorHost(destination, topLevelCollectorHost);
  if (host !== null && (host.includes('.') || host.includes(':'))) return host;
  return resolveRegion(destination.licenseKey, host);
}

export function summarizeTiers(
  tiers: readonly ResolvedTier[],
  topLevelCollectorHost?: string | null,
): readonly TierSummary[] {
  const primaryName = primaryTierName(tiers);
  return tiers.map((t) => ({
    name: t.name,
    type: t.destination.type,
    ...(t.destination.type === 'nr'
      ? {
          ...(t.destination.accountId !== undefined && { accountId: t.destination.accountId }),
          region: tierRegion(t.destination, topLevelCollectorHost),
        }
      : { path: t.destination.path }),
    primary: t.name === primaryName,
    metrics: carriesMetrics(t, primaryName),
    eventTypes: t.eventTypes,
  }));
}

// ---------------------------------------------------------------------------
// validateTiers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runs one tier's `licenseKeyCommand`. Returns undefined when the caller
 * chose not to run helpers; the tier then carries an empty key and the caller
 * must not use it.
 */
export type TierLicenseKeyResolver = (
  tierName: string,
  argv: readonly string[],
) => string | undefined;

export interface ValidateTiersOptions {
  readonly knownEventTypes?: readonly string[];
  readonly resolveLicenseKey?: TierLicenseKeyResolver;
}

function validateLicenseKeyCommand(raw: unknown, tierName: string): readonly string[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some((a) => typeof a !== 'string' || a === '')
  ) {
    throw new Error(
      `Tier "${tierName}" destination.licenseKeyCommand must be a non-empty array of non-empty strings (the command's argv).`,
    );
  }
  return raw as string[];
}

function validateDestination(
  raw: unknown,
  tierName: string,
  resolveLicenseKey: TierLicenseKeyResolver | undefined,
): TierDestination {
  if (!isRecord(raw)) {
    throw new Error(
      `Tier "${tierName}" is missing a destination object. ` +
        `Expected { "type": "nr", "licenseKey": "..." } or { "type": "local", "path": "..." }.`,
    );
  }

  if (raw.type === 'nr') {
    // Deliberately never interpolate the licenseKey value into the message —
    // config-load errors surface on stderr and in support pastes.
    let licenseKey: string;
    if (raw.licenseKeyCommand !== undefined) {
      const argv = validateLicenseKeyCommand(raw.licenseKeyCommand, tierName);
      if (raw.licenseKey !== undefined) {
        logger.warn(
          'Both licenseKey and licenseKeyCommand are set on a tier; using licenseKeyCommand',
          {
            tier: tierName,
          },
        );
      }
      licenseKey = resolveLicenseKey?.(tierName, argv) ?? '';
    } else if (typeof raw.licenseKey !== 'string' || raw.licenseKey.trim() === '') {
      throw new Error(
        `Tier "${tierName}" destination.type='nr' requires a non-empty licenseKey or a licenseKeyCommand.`,
      );
    } else {
      licenseKey = raw.licenseKey;
    }
    // Optional: the license key selects the account, so the ID is for display only.
    if (
      raw.accountId !== undefined &&
      (typeof raw.accountId !== 'string' || !/^\d{1,12}$/.test(raw.accountId))
    ) {
      throw new Error(
        `Tier "${tierName}" destination.accountId must be 1–12 decimal digits (as a JSON string).`,
      );
    }
    // Optional: a free string like the top-level `collectorHost` (a region keyword or a host).
    if (
      raw.collectorHost !== undefined &&
      (typeof raw.collectorHost !== 'string' || raw.collectorHost.trim() === '')
    ) {
      throw new Error(`Tier "${tierName}" destination.collectorHost must be a non-empty string.`);
    }
    return {
      type: 'nr',
      licenseKey,
      ...(raw.accountId !== undefined && { accountId: raw.accountId }),
      ...(raw.collectorHost !== undefined && { collectorHost: raw.collectorHost.trim() }),
    };
  }

  if (raw.type === 'local') {
    if (raw.collectorHost !== undefined) {
      throw new Error(
        `Tier "${tierName}" sets collectorHost on a destination.type='local' tier. ` +
          "Only an 'nr' tier sends to a New Relic region.",
      );
    }
    if (typeof raw.path !== 'string' || raw.path.trim() === '') {
      throw new Error(`Tier "${tierName}" destination.type='local' requires a non-empty path.`);
    }
    // Normalize to an absolute path so a relative value doesn't silently
    // follow the process cwd (which differs between --stdio and --local).
    return { type: 'local', path: resolve(raw.path) };
  }

  throw new Error(
    `Tier "${tierName}" destination.type must be 'nr' or 'local'. Received: ${JSON.stringify(raw.type)}`,
  );
}

function validateEventTypes(
  raw: unknown,
  tierName: string,
  known: ReadonlySet<string>,
): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `Tier "${tierName}" requires a non-empty eventTypes array (use ["*"] to route every event type).`,
    );
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`Tier "${tierName}" eventTypes entries must be non-empty strings.`);
    }
    if (RETIRED_EVENT_TYPES.has(entry)) {
      logger.warn(
        'Tier lists an event type that no longer exists and was ignored. Security alerts are ' +
          'sent as AiAuditEvent, which is personal-only. Add AiAuditEvent to this tier to receive them.',
        { tier: tierName, eventType: entry },
      );
      continue;
    }
    if (entry !== WILDCARD_EVENT_TYPE && !known.has(entry)) {
      throw new Error(
        `Tier "${tierName}" lists unknown event type "${entry}". ` +
          `Known event types: ${[...known].join(', ')} (or "${WILDCARD_EVENT_TYPE}" for all).`,
      );
    }
    if (!out.includes(entry)) out.push(entry);
  }
  if (out.length === 0) {
    throw new Error(
      `Tier "${tierName}" lists only SecurityAlert, which no longer exists. ` +
        'Security alerts are sent as AiAuditEvent, which is personal-only. ' +
        'List AiAuditEvent in this tier to receive them.',
    );
  }
  return out;
}

/** `metrics` is a boolean opt-in on an `nr` tier. A `local` tier has no Metric API to send to. */
function validateMetricsFlag(
  raw: unknown,
  tierName: string,
  destination: TierDestination,
): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== 'boolean') {
    throw new Error(`Tier "${tierName}" metrics must be true or false.`);
  }
  if (raw && destination.type !== 'nr') {
    throw new Error(
      `Tier "${tierName}" sets metrics: true on a destination.type='local' tier. ` +
        "Only an 'nr' tier can receive the aggregated Metric API gauges.",
    );
  }
  return raw;
}

/**
 * `logs` is a boolean on an `nr` tier. `false` keeps the audit log entries (tool
 * names, file paths, commands) out of the NR Logs API when this tier is primary.
 * A `local` tier never receives them, so setting it there is an error.
 */
function validateLogsFlag(raw: unknown, tierName: string, destination: TierDestination): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== 'boolean') {
    throw new Error(`Tier "${tierName}" logs must be true or false.`);
  }
  if (destination.type !== 'nr') {
    throw new Error(
      `Tier "${tierName}" sets logs on a destination.type='local' tier. ` +
        "Only an 'nr' tier can receive NR Logs API audit entries.",
    );
  }
  return raw;
}

/**
 * Validate and normalize a raw `tiers` array from the config file.
 *
 * Throws (fail-fast at config load, matching the licenseKey/accountId/
 * homelabServerUrl convention in `loadMcpConfig()`) on: an empty array, a
 * non-object entry, a blank or duplicate name, an unknown destination type,
 * an `nr` destination missing `licenseKey`/`accountId`, a `local` destination
 * missing `path`, an empty or unknown-valued `eventTypes`, or an array with no
 * `nr`-type tier at all (the primary tier carries the aggregated Metric API
 * and NR Logs API streams, so at least one is required).
 *
 * WARNS but never blocks when a `personal-only` event type is routed to any
 * tier other than `DEFAULT_TIER_NAME` — routing sensitive data broadly stays a
 * deliberate, informed operator choice.
 */
export function validateTiers(
  tiers: readonly unknown[],
  options: ValidateTiersOptions = {},
): ResolvedTier[] {
  const { knownEventTypes = KNOWN_EVENT_TYPES, resolveLicenseKey } = options;
  if (tiers.length === 0) {
    throw new Error(
      'tiers must contain at least one tier. Remove the "tiers" key entirely to use the ' +
        'implicit default tier built from licenseKey/accountId.',
    );
  }

  const known = new Set(knownEventTypes);
  const seenNames = new Set<string>();
  const resolved: ResolvedTier[] = [];

  // The primary tier is the FIRST nr-type tier in array order — it always
  // carries the aggregated Metric API stream, and alone carries NR Logs API
  // audit entries, OTLP export, and event-send-health counters, regardless of
  // its own eventTypes. Tracked as we walk `tiers` in order so the wildcard warning
  // below can exempt it (see the primary-tier warning after the loop).
  let primaryTierName: string | undefined;
  let primaryLogs = true;

  for (let i = 0; i < tiers.length; i++) {
    const raw = tiers[i];
    if (!isRecord(raw)) {
      throw new Error(`tiers[${i}] must be an object with name, destination, and eventTypes.`);
    }

    const name = raw.name;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(`tiers[${i}].name must be a non-empty string.`);
    }
    if (seenNames.has(name)) {
      throw new Error(`Duplicate tier name "${name}". Tier names must be unique.`);
    }
    seenNames.add(name);

    const destination = validateDestination(raw.destination, name, resolveLicenseKey);
    const eventTypes = validateEventTypes(raw.eventTypes, name, known);
    const metrics = validateMetricsFlag(raw.metrics, name, destination);
    const logs = validateLogsFlag(raw.logs, name, destination);

    const isPrimaryTier = destination.type === 'nr' && primaryTierName === undefined;
    if (isPrimaryTier) primaryTierName = name;

    if (name !== DEFAULT_TIER_NAME) {
      for (const eventType of eventTypes) {
        if (eventType === WILDCARD_EVENT_TYPE) {
          // A wildcard on the operator's own primary tier is expected —
          // being primary is itself flagged by the dedicated warning below,
          // regardless of eventTypes. Only warn here for a non-primary tier.
          if (!isPrimaryTier) {
            logger.warn(
              'Tier routes ALL event types — including personal-only ones — to a non-default destination',
              { tier: name, personalOnlyEventTypes: [...PERSONAL_ONLY_EVENT_TYPES] },
            );
          }
          continue;
        }
        if (EVENT_TYPE_SENSITIVITY[eventType as KnownEventType] === 'personal-only') {
          logger.warn('Tier routes a personal-only event type to a non-default destination', {
            tier: name,
            eventType,
            sensitivity: 'personal-only',
          });
        }
      }
    }

    if (isPrimaryTier) primaryLogs = logs;
    resolved.push({
      name,
      destination,
      eventTypes,
      ...(metrics && { metrics }),
      ...(!logs && { logs }),
    });
  }

  if (!resolved.some((tier) => tier.destination.type === 'nr')) {
    throw new Error(
      "At least one tier must have destination.type='nr' — the aggregated Metric API stream " +
        'and NR Logs API audit entries are delivered through the first nr-type tier (the primary tier).',
    );
  }

  if (primaryTierName !== undefined && primaryTierName !== DEFAULT_TIER_NAME) {
    logger.warn(
      'Primary tier is not named "default" — it carries the aggregated Metric API stream, ' +
        (primaryLogs
          ? 'NR Logs API audit entries (file_path/command/redacted detail), OTLP export, and '
          : 'OTLP export and ') +
        'event-send-health counters regardless of its own eventTypes',
      { tier: primaryTierName, auditLogEntries: primaryLogs },
    );
  }

  return resolved;
}
