import { readFileSync } from 'node:fs';

import type { TierPosition } from '../transport/tier-merge.js';

export const TIER_POSITIONS: readonly TierPosition[] = ['first', 'last'];

/** Reads the JSON tier definition named by `--tier-file`. Shape checks live in `mergeTier`. */
export function readTierFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (err) {
    throw new Error(
      `Cannot read --tier-file ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`--tier-file ${path} is not valid JSON.`);
  }
}
