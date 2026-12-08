import { isAbsolute, resolve } from 'node:path';

import { mergeTier } from '../transport/tier-merge.js';
import type { TierPosition } from '../transport/tier-merge.js';
import {
  SAFE_SHARED_EVENT_TYPES,
  WILDCARD_EVENT_TYPE,
  validateTiers,
} from '../transport/tier-types.js';
import { REGIONS } from './regions.js';
import type { WizardPrompts } from './wizard-prompts.js';

export interface WizardTierChoice {
  readonly tier: Record<string, unknown>;
  readonly position: TierPosition;
}

type EventTypeChoice = 'safe' | 'all' | 'custom';

const INHERIT_REGION = 'inherit';

const ACCOUNT_ID_PATTERN = /^\d{1,12}$/;

/** Splits a typed command into argv on whitespace. Paths that contain spaces are not supported. */
function splitCommand(raw: string): string[] {
  return raw.split(/\s+/).filter((part) => part !== '');
}

export interface AskForTierOptions {
  /**
   * Stores a typed tier key somewhere other than `config.json` and returns the
   * argv that reads it back, or null when that failed. Absent when the machine
   * has no such store, in which case a key command is required.
   */
  readonly storeKey?: (tierName: string, key: string) => string[] | null;
}

/**
 * Asks whether to add one more destination and, if so, what it is. Returns
 * null when the user declines or the tier's key could not be stored. Nothing
 * here writes a file: the caller merges the answer with `addWizardTier`.
 */
export async function askForTier(
  ask: WizardPrompts,
  print: (line: string) => void,
  options: AskForTierOptions = {},
): Promise<WizardTierChoice | null> {
  print('\nA tier sends a copy of your events to one more destination, such as a shared team');
  print('or organization account, or a directory on disk. Your own account keeps working.');
  const wantsTier = await ask.confirm({
    message: 'Add another tier?',
    initialValue: false,
  });
  if (!wantsTier) return null;

  const name = await ask.text({
    message: 'Tier name — a label such as "team" or "org" (each name can be used once)',
    validate: (v) => (v === '' ? 'A tier name is required.' : undefined),
  });
  const type = await ask.select<'nr' | 'local'>({
    message: 'Tier type',
    options: [
      { value: 'nr', label: 'New Relic account', hint: 'sent with that account’s license key' },
      { value: 'local', label: 'Directory on disk', hint: 'JSONL files, one per day' },
    ],
    initialValue: 'nr',
  });

  let destination: Record<string, unknown>;
  if (type === 'nr') {
    const accountId = await ask.text({
      message: 'Tier account ID — optional, shown in diagnostics only',
      placeholder: 'press Enter to skip',
      validate: (v) =>
        v === '' || ACCOUNT_ID_PATTERN.test(v) ? undefined : 'Must be 1–12 digits.',
    });
    const command = await ask.text({
      message: options.storeKey
        ? 'Tier key command — a command that prints this tier’s license key (Enter to type the key and store it in the macOS Keychain instead)'
        : 'Tier key command — a command that prints this tier’s license key, so the key stays out of config.json',
      placeholder: '/usr/local/libexec/nr-preflight-key',
      validate: (v) => {
        if (v === '') return options.storeKey ? undefined : 'A key command is required.';
        return isAbsolute(splitCommand(v)[0] ?? '')
          ? undefined
          : 'Start with the absolute path to the program, such as /usr/local/bin/op.';
      },
    });
    destination = { type: 'nr', ...(accountId ? { accountId } : {}) };
    if (command) {
      destination.licenseKeyCommand = splitCommand(command);
    } else if (options.storeKey) {
      const key = await ask.password({
        message: 'Tier license key — stored in the macOS Keychain, not in config.json',
        validate: (v) => (v === '' ? 'A license key is required.' : undefined),
      });
      const argv = options.storeKey(name, key);
      if (!argv) {
        print('  ⚠ Tier not added: its key could not be stored. Use a key command instead.');
        return null;
      }
      destination.licenseKeyCommand = argv;
    }
    const region = await ask.select<string>({
      message: 'Tier region — where this tier’s New Relic account lives',
      options: [
        {
          value: INHERIT_REGION,
          label: 'Same as my own account',
          hint: 'uses the top-level setting, then the key’s prefix',
        },
        ...REGIONS.map((r) => ({ value: r.key, label: r.menuLabel, hint: r.displayHost })),
      ],
      initialValue: INHERIT_REGION,
    });
    if (region !== INHERIT_REGION) destination.collectorHost = region;
  } else {
    const path = await ask.text({
      message: 'Tier directory — where the JSONL files are written',
      validate: (v) =>
        isAbsolute(v) ? undefined : 'Type an absolute path. A leading ~ is not expanded.',
    });
    destination = { type: 'local', path: resolve(path) };
  }

  print('\nSafe-shared event types are aggregate counts, durations and costs. Personal-only');
  print('types carry file paths and commands. Send only safe-shared types to a shared tier.');
  const eventChoice = await ask.select<EventTypeChoice>({
    message: 'Which events does this tier receive?',
    options: [
      { value: 'safe', label: 'Safe-shared types only', hint: 'recommended for a shared tier' },
      { value: 'all', label: 'Every event type', hint: 'includes file paths and commands' },
      { value: 'custom', label: 'A list I type' },
    ],
    initialValue: 'safe',
  });
  let eventTypes: string[];
  if (eventChoice === 'safe') {
    eventTypes = [...SAFE_SHARED_EVENT_TYPES];
  } else if (eventChoice === 'all') {
    eventTypes = [WILDCARD_EVENT_TYPE];
  } else {
    const typed = await ask.text({
      message: 'Event types, separated by commas',
      validate: (v) => (v === '' ? 'List at least one event type.' : undefined),
    });
    eventTypes = typed
      .split(',')
      .map((e) => e.trim())
      .filter((e) => e !== '');
  }

  const tier: Record<string, unknown> = { name, destination, eventTypes };
  if (type === 'nr') {
    const metrics = await ask.confirm({
      message:
        'Send this tier the aggregated gauges too? They carry developer, session_id and repo_url. Without them, dashboards and alerts that read FROM Metric are empty in that account',
      initialValue: true,
    });
    if (metrics) tier.metrics = true;
  }

  print('\nThe first New Relic tier in the list is the primary tier. It alone receives the audit');
  print('log entries (tool names, file paths, commands), OTLP and send-health, whatever its');
  print('event types say. Your own account stays primary unless you put this tier first.');
  const position = await ask.select<TierPosition>({
    message: 'Where does this tier go?',
    options: [
      { value: 'last', label: 'Last', hint: 'your own account stays primary' },
      {
        value: 'first',
        label: 'First',
        hint: 'this tier becomes primary if it is a New Relic tier',
      },
    ],
    initialValue: 'last',
  });

  return { tier, position };
}

export interface AddWizardTierResult {
  readonly config: Record<string, unknown>;
  readonly notes: readonly string[];
  /** False when a tier of that name was already in the config, which is left as it was. */
  readonly changed: boolean;
}

/**
 * Merges the tier into the config with `mergeTier`, then checks the result with
 * `validateTiers` the way the config loader will. Throws, leaving the caller's
 * config untouched, when the merged tiers would fail to load. A `licenseKeyCommand`
 * is not run.
 */
export function addWizardTier(
  config: Readonly<Record<string, unknown>>,
  choice: WizardTierChoice,
): AddWizardTierResult {
  const merged = mergeTier(config, choice.tier, { position: choice.position });
  if (Array.isArray(merged.config.tiers)) validateTiers(merged.config.tiers);
  return merged;
}
