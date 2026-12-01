import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import {
  localAlertRuleSchema,
  parseLocalAlertRules,
  type LocalAlertRule,
} from './local-alert-rule.js';

export interface RulesFileState {
  /** Hash of the file's exact bytes ('' hashes for an absent file). */
  readonly revision: string;
  readonly rules: readonly LocalAlertRule[];
  /** One message per entry that failed validation or repeated an id. */
  readonly invalid: readonly string[];
  /** True when the file is not valid JSON. */
  readonly unparseable: boolean;
}

function hashOf(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Reads the rules file. An absent file is an empty rule set. Throws on other IO errors. */
export function readRulesFile(path: string): RulesFileState {
  let raw = '';
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const revision = hashOf(raw);
  if (raw.trim() === '') return { revision, rules: [], invalid: [], unparseable: false };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { revision, rules: [], invalid: [], unparseable: true };
  }
  const { valid, invalid } = parseLocalAlertRules(json);
  return {
    revision,
    rules: valid,
    invalid: invalid.map((i) => i.error),
    unparseable: false,
  };
}

/**
 * Validates a rule list a client asks to save. Returns the parsed rules, or
 * one `rules[i].field: message` line per problem. Unlike
 * `parseLocalAlertRules`, a bad entry fails the whole list rather than being
 * skipped, so a save never drops a rule the user can still see.
 */
export function validateRulesForSave(input: unknown): {
  readonly rules: readonly LocalAlertRule[];
  readonly errors: readonly string[];
} {
  if (!Array.isArray(input)) return { rules: [], errors: ['rules must be an array'] };
  const rules: LocalAlertRule[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  input.forEach((item: unknown, index) => {
    const result = localAlertRuleSchema.safeParse(item);
    if (!result.success) {
      for (const issue of result.error.issues) {
        errors.push(`rules[${index}].${issue.path.join('.') || '<root>'}: ${issue.message}`);
      }
      return;
    }
    if (seen.has(result.data.id)) {
      errors.push(`rules[${index}].id: duplicate id '${result.data.id}'`);
      return;
    }
    seen.add(result.data.id);
    rules.push(result.data);
  });
  return { rules, errors };
}

/**
 * Writes the rules in place and returns the new revision. The file is
 * rewritten rather than swapped in with a rename: the engine's `fs.watch` is
 * bound to the file's inode, so a rename would silently end live reload for
 * every later hand edit. A write truncates first, so when it fails partway
 * the old bytes are put back rather than leaving the file empty.
 * `write` exists so a test can fail the write.
 */
export function writeRulesFile(
  path: string,
  rules: readonly LocalAlertRule[],
  write: typeof writeFileSync = writeFileSync,
): string {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = existsSync(path) ? realpathSync(path) : path;
  const text = `${JSON.stringify(rules, null, 2)}\n`;
  const previous = existsSync(target) ? readFileSync(target) : undefined;
  try {
    write(target, text, { mode: 0o600 });
  } catch (err) {
    if (previous) writeFileSync(target, previous);
    throw err;
  }
  // `mode` applies only when the write creates the file.
  chmodSync(target, 0o600);
  return hashOf(text);
}
