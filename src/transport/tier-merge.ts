/**
 * Adds one tier to a raw (unvalidated) config object without losing what the
 * config already ships. Pure: no I/O, no environment, the input is not mutated.
 *
 * Rules, each of which exists because the config loader behaves this way:
 * - A `tiers` array replaces the flat `licenseKey`/`accountId` (the implicit
 *   `default` tier only exists when there is no array), so a flat key is written
 *   out as an explicit `default` tier before the array is created.
 * - The first `nr` tier is the primary tier, so where the new tier goes matters.
 * - `tiers` under `mode: 'local'` fails config load, so local or unset becomes `both`.
 * - Cloud and both modes still require a top-level key, so a config that has none
 *   takes the new `nr` tier's key.
 * - `collectorHost` is not a per-tier setting, so a tier's value is lifted to the
 *   top level, and only when the config has none.
 */

export type TierPosition = 'first' | 'last';

export interface MergeTierOptions {
  /** Where the new tier goes among the tiers. Default `last`, which leaves the user's existing account primary; `first` makes an `nr` tier the primary tier. */
  readonly position?: TierPosition;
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
  const { collectorHost: tierCollectorHost, ...tierBody } = tier;

  let base: unknown[];
  if (existingTiers) {
    base = [...existingTiers];
  } else {
    const carried = carriedDefaultTier(config);
    base = carried ? [carried] : [];
    if (carried) notes.push('Kept the existing license key as the "default" tier.');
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

  if (nonEmptyString(tierCollectorHost)) {
    if (nonEmptyString(config.collectorHost)) {
      if (config.collectorHost !== tierCollectorHost) {
        notes.push(
          `Kept the config's collectorHost "${config.collectorHost}"; it applies to every tier and the tier asked for "${tierCollectorHost}".`,
        );
      }
    } else {
      merged.collectorHost = tierCollectorHost;
      notes.push(
        `Set collectorHost "${tierCollectorHost}" at the top level; it applies to every tier.`,
      );
    }
  }

  const hasTopLevelKey =
    nonEmptyString(config.licenseKey) || Array.isArray(config.licenseKeyCommand);
  const destination = tier.destination as Json;
  if (!hasTopLevelKey && destination.type === 'nr') {
    if (Array.isArray(destination.licenseKeyCommand)) {
      merged.licenseKeyCommand = destination.licenseKeyCommand;
    } else if (nonEmptyString(destination.licenseKey)) {
      merged.licenseKey = destination.licenseKey;
    }
  }

  return { config: merged, changed: true, notes };
}
