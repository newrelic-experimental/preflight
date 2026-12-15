import { isAbsolute } from 'node:path';

/**
 * Adds one tier to a raw (unvalidated) config object without losing what the
 * config already ships. Pure: no I/O, no environment, the input is not mutated.
 *
 * Rules, each of which exists because the config loader behaves this way:
 * - A `tiers` array replaces the flat `licenseKey`/`accountId` (the implicit
 *   `default` tier only exists when there is no array), so a flat key is written
 *   out as an explicit `default` tier before the array is created.
 * - The first `nr` tier is the primary tier, so where the new tier goes matters.
 *   The primary tier receives the audit log whatever its `eventTypes` say, so an
 *   `nr` tier that would become primary is refused unless the caller asked for
 *   `first` or the tier sets `logs: false`, which keeps the audit log off it. A
 *   config with no `nr` account of its own hits this at `last` too.
 * - A `licenseKeyCommand` must start with an absolute path, as config load requires.
 * - `tiers` under `mode: 'local'` fails config load, so local or unset becomes `both`.
 * - Cloud and both modes still require a top-level key, so a config that has none
 *   takes the new `nr` tier's key.
 * - A tier's `collectorHost` belongs to that tier's `destination`. A tier file may
 *   still put it beside `destination`; it is moved inside. The top level is left
 *   alone, except when the tier's key is copied there (see above): the top-level key
 *   then comes with the tier's host, unless the config already has one.
 */

export type TierPosition = 'first' | 'last';

export interface MergeTierOptions {
  /** Where the new tier goes among the tiers. Default `last`, which leaves the user's existing account primary; `first` makes an `nr` tier the primary tier. */
  readonly position?: TierPosition;
}

/**
 * Why the config has no `nr` account to stay primary: none at all, or a `tiers`
 * array with no `nr` tier, which replaces any top-level key at load.
 */
export type NoPrimaryAccount = 'no-account' | 'no-nr-tier';

const NO_PRIMARY_ACCOUNT: Record<
  NoPrimaryAccount,
  { readonly cause: string; readonly fix: string }
> = {
  'no-account': {
    cause: 'the config has no New Relic account of its own',
    fix: 'Add your own license key first',
  },
  'no-nr-tier': {
    cause: 'its tiers have no New Relic tier, and a tiers array replaces the top-level license key',
    fix: 'Add a New Relic tier of your own to tiers first',
  },
};

/** Thrown when an `nr` tier would become the primary tier without the caller asking for `first`. */
export class TierWouldBePrimaryError extends Error {
  readonly tierName: string;
  readonly reason: NoPrimaryAccount;

  constructor(tierName: string, reason: NoPrimaryAccount) {
    const { cause, fix } = NO_PRIMARY_ACCOUNT[reason];
    super(
      `Tier "${tierName}" would become the primary tier: ${cause}. ` +
        'The primary tier receives the audit log (tool names, file paths, commands) whatever its eventTypes say. ' +
        `${fix}, put this tier first to make it the primary tier on purpose, or set "logs": false on it to keep the audit log off it.`,
    );
    this.name = 'TierWouldBePrimaryError';
    this.tierName = tierName;
    this.reason = reason;
  }
}

export interface MergeTierResult {
  readonly config: Record<string, unknown>;
  /** False when a tier of that name already existed and the config came back unchanged. */
  readonly changed: boolean;
  /** Human-readable notes about what the merge did that the caller may want to print. */
  readonly notes: readonly string[];
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Checks the parts of a tier this merge reads. Full validation stays with `validateTiers()` at load. */
function assertTierShape(tier: unknown): asserts tier is Json & { name: string } {
  if (!isRecord(tier)) throw new Error('A tier must be a JSON object.');
  if (!nonEmptyString(tier.name)) throw new Error('A tier needs a non-empty "name".');
  if (!isRecord(tier.destination)) {
    throw new Error(`Tier "${tier.name}" is missing a destination object.`);
  }
  if (!Array.isArray(tier.eventTypes) || tier.eventTypes.length === 0) {
    throw new Error(`Tier "${tier.name}" requires a non-empty eventTypes array.`);
  }
  const command = tier.destination.licenseKeyCommand;
  if (Array.isArray(command) && !(typeof command[0] === 'string' && isAbsolute(command[0]))) {
    throw new Error(
      `Tier "${tier.name}" destination.licenseKeyCommand: the first array element must be an absolute path to the executable.`,
    );
  }
}

function carriedDefaultTier(config: Json): Json | undefined {
  let destination: Json;
  if (Array.isArray(config.licenseKeyCommand)) {
    destination = { type: 'nr', licenseKeyCommand: config.licenseKeyCommand };
  } else if (nonEmptyString(config.licenseKey)) {
    destination = { type: 'nr', licenseKey: config.licenseKey };
  } else {
    return undefined;
  }
  if (config.accountId !== undefined && config.accountId !== null) {
    destination.accountId = String(config.accountId);
  }
  return { name: 'default', destination, eventTypes: ['*'], metrics: true };
}

export function mergeTier(
  config: Readonly<Json>,
  tier: unknown,
  options: MergeTierOptions = {},
): MergeTierResult {
  assertTierShape(tier);
  const position = options.position ?? 'last';

  const existingTiers = config.tiers;
  if (existingTiers !== undefined && !Array.isArray(existingTiers)) {
    throw new Error('The config "tiers" value must be an array.');
  }
  if (existingTiers?.some((t) => isRecord(t) && t.name === tier.name)) {
    return { config: { ...config }, changed: false, notes: [] };
  }

  const notes: string[] = [];
  const { collectorHost: besideDestination, ...tierWithoutHost } = tier;
  const destinationHost = (tier.destination as Json).collectorHost;
  const tierCollectorHost = nonEmptyString(destinationHost) ? destinationHost : besideDestination;
  const tierBody: Json =
    (tier.destination as Json).type === 'nr' && nonEmptyString(tierCollectorHost)
      ? {
          ...tierWithoutHost,
          destination: { ...(tier.destination as Json), collectorHost: tierCollectorHost },
        }
      : tierWithoutHost;
  if ((tier.destination as Json).type !== 'nr' && nonEmptyString(besideDestination)) {
    notes.push(`Ignored collectorHost on the "${tier.name}" tier: only an nr tier has a region.`);
  }

  let base: unknown[];
  if (existingTiers) {
    base = [...existingTiers];
  } else {
    const carried = carriedDefaultTier(config);
    base = carried ? [carried] : [];
    if (carried) notes.push('Kept the existing license key as the "default" tier.');
  }

  const isNrTier = (tier.destination as Json).type === 'nr';
  const logsOff = tier.logs === false;
  const hasNrBase = base.some(
    (t) => isRecord(t) && isRecord(t.destination) && t.destination.type === 'nr',
  );
  if (isNrTier && position !== 'first' && !hasNrBase && !logsOff) {
    throw new TierWouldBePrimaryError(tier.name, existingTiers ? 'no-nr-tier' : 'no-account');
  }
  if (isNrTier && (position === 'first' || !hasNrBase)) {
    notes.push(
      logsOff
        ? `"${tier.name}" is now the primary tier. Its logs are off, so the audit log (tool names, file paths, commands) is not sent.`
        : `"${tier.name}" is now the primary tier: it receives the audit log (tool names, file paths, commands).`,
    );
  }

  const merged: Json = {
    ...config,
    mode:
      config.mode === undefined || config.mode === null || config.mode === 'local'
        ? 'both'
        : config.mode,
    tiers: position === 'first' ? [tierBody, ...base] : [...base, tierBody],
  };
  if (merged.mode !== config.mode) notes.push('Changed mode to "both": tiers need cloud or both.');

  const hasTopLevelKey =
    nonEmptyString(config.licenseKey) || Array.isArray(config.licenseKeyCommand);
  const destination = tier.destination as Json;
  if (!hasTopLevelKey && destination.type === 'nr') {
    if (Array.isArray(destination.licenseKeyCommand)) {
      merged.licenseKeyCommand = destination.licenseKeyCommand;
    } else if (nonEmptyString(destination.licenseKey)) {
      merged.licenseKey = destination.licenseKey;
    }
    if (nonEmptyString(tierCollectorHost) && !nonEmptyString(config.collectorHost)) {
      merged.collectorHost = tierCollectorHost;
      notes.push(
        `Set collectorHost "${tierCollectorHost}" at the top level too: the top-level key is the tier's key.`,
      );
    }
  }

  return { config: merged, changed: true, notes };
}
