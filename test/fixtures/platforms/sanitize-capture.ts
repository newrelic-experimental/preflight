/**
 * Turns the raw output of a hook recorder into committable fixture events.
 *
 * Raw captures hold the capturing machine's paths, real session and tool-call
 * ids, and wall-clock timestamps. This replaces each with a fixed value,
 * passes every string through `redactSecrets()`, and throws when anything
 * machine-specific is still present, so a capture that would leak never
 * reaches disk.
 */
import { redactSecrets } from '../../../src/redaction-patterns.js';

import {
  accountNamePattern,
  escapeRegExp,
  findLeaks,
  FIXTURE_ACCOUNT_NAME,
  FIXTURE_LS_TIME,
  ISO_TIME_PATTERN,
  LS_TIME_PATTERN,
  USER_ID_PATTERN,
} from './leak-checks.js';
import { pluginInput, type FixtureEvent, type PlatformFixture } from './platform-fixture-schema.js';

/** One recorder output file: the hook command's argv, selected env var names, and its raw stdin. */
export interface RawCapture {
  readonly argv: readonly string[];
  readonly envNames: readonly string[];
  readonly stdin: string;
}

export interface SanitizeOptions {
  readonly platform: string;
  readonly homeDir: string;
  /** The directory the capture ran in, for a platform whose payloads carry no `cwd`. */
  readonly projectDir?: string;
  /** The tool's own config home (such as `QWEN_HOME`), for a capture whose payloads point into it. */
  readonly toolHome?: string;
  /** Env names the capturing machine's own settings put there (a managed `env` block), not the platform. */
  readonly excludeEnvNames?: readonly string[];
  /**
   * Other names of the capturing user than the home directory's account name, such as the GitHub
   * login a tool puts into branch names and env names. Each is replaced with the fixture account
   * wherever it appears, env names included.
   */
  readonly scrubNames?: readonly string[];
}

export interface SanitizedCapture {
  readonly events: readonly FixtureEvent[];
  readonly hookEnvNames: readonly string[];
  readonly hookLabelSource: PlatformFixture['meta']['hookLabelSource'];
}

export const FIXTURE_PROJECT_DIR = '/work/project';
export const FIXTURE_HOME_DIR = '/home/user';
export const FIXTURE_SCRATCH_DIR = '/work/scratch';
export const FIXTURE_TOOL_HOME = '/work/tool-home';
export const FIXTURE_EPOCH_MS = 1_800_000_000_000;
export const FIXTURE_TIMESTAMP_STEP_MS = 100;

/** Every placeholder path and id word this module writes, lowercase. */
const PLACEHOLDER_TEXT = [
  FIXTURE_PROJECT_DIR,
  FIXTURE_HOME_DIR,
  FIXTURE_SCRATCH_DIR,
  FIXTURE_TOOL_HOME,
  'fixture-call-',
  'fixture-prompt-',
].join(' ');

/** The fixed time of the `index`th event, as epoch milliseconds. */
export function fixtureTimestamp(index: number): number {
  return FIXTURE_EPOCH_MS + index * FIXTURE_TIMESTAMP_STEP_MS;
}

/** The fixed time of the `index`th event, as an ISO string, for platforms that send one. */
export function fixtureTimestampIso(index: number): string {
  return new Date(fixtureTimestamp(index)).toISOString();
}

/** The shapes this module writes for ids, so the corpus test can require them. */
export const SESSION_PLACEHOLDER_PATTERN = /^(?:[a-z]+_)?00000000-0000-4000-8000-\d{12}$/;
export const CALL_PLACEHOLDER_PATTERN = /^(?:[a-z]+_)?fixture-call-\d{4}$/;
/** A prompt placeholder, then the `#<agent>#<n>` part of the original when it had one. */
export const PROMPT_PLACEHOLDER_PATTERN = /^fixture-prompt-\d{4}(?:#.*)?$/;
/** A UUID the capture held outside any id key, numbered in the order it first appeared. */
export const STRAY_PLACEHOLDER_PATTERN = /^00000000-0000-4000-9000-\d{12}$/;
export const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// `sessionID` and `callID` are opencode's, which a plugin receives inside its `input` object.
export const SESSION_ID_KEYS = [
  'session_id',
  'sessionId',
  'sessionID',
  'agent_id',
  'parent_agent_id',
] as const;
export const CALL_ID_KEYS = ['tool_use_id', 'tool_call_id', 'toolCallId', 'callID'] as const;
const PROMPT_ID_KEYS = ['prompt_id'] as const;
/**
 * For every platform but Claude Code, only env names a platform detector could key on survive; the
 * capturing shell's own variables do not. Qwen Code sets `CLAUDE_PROJECT_DIR` and `GEMINI_PROJECT_DIR`
 * for its hooks, so those are kept, but not the rest of `CLAUDE*`: a capture run from inside Claude
 * Code would otherwise list its names.
 */
const HOOK_ENV_NAME_PATTERN =
  /^(?:KIRO|COPILOT|DEVIN|WINDSURF|QWEN|GEMINI_|OPENCODE|KILO|CLAUDE_PROJECT_DIR$|MCP_CLIENT|NEW_RELIC_AI)/;
/**
 * A Claude Code capture runs with a clean env, so every `CLAUDE` name its hook saw is Claude Code's,
 * and all of them are kept as a record of what it sets, not only the ones a detector reads.
 */
const CLAUDE_CODE_ENV_NAME_PATTERN = new RegExp(`${HOOK_ENV_NAME_PATTERN.source}|^CLAUDE`);

/** The env names a capture of `platform` keeps. */
export function hookEnvNamePattern(platform: string): RegExp {
  return platform === 'claude-code' ? CLAUDE_CODE_ENV_NAME_PATTERN : HOOK_ENV_NAME_PATTERN;
}

type Payload = Record<string, unknown>;

/**
 * The Copilot CLI hook payload carries no event name, so the hook is read off
 * which fields it has. The rules are disjoint: only a failure has `error`, only
 * a completed call has `toolResult`, and so on.
 */
function inferCopilotCliHook(payload: Payload): string {
  if ('toolName' in payload) {
    if ('error' in payload) return 'postToolUseFailure';
    if ('toolResult' in payload) return 'postToolUse';
    return 'preToolUse';
  }
  if ('prompt' in payload) return 'userPromptSubmitted';
  if ('source' in payload) return 'sessionStart';
  if ('reason' in payload) return 'sessionEnd';
  throw new Error(`Cannot infer a Copilot CLI hook from keys: ${Object.keys(payload).join(',')}`);
}

type HookLabelSource = PlatformFixture['meta']['hookLabelSource'];

/**
 * The payload's own event name when it has one. Otherwise the Copilot CLI inference, or the
 * event the recorder was registered under, which a recorder that is given one passes as its
 * first argument: the GitHub Copilot app sends some events with no event name in the payload.
 */
function hookFor(
  platform: string,
  payload: Payload,
  argv: readonly string[],
): { hook: string; source: HookLabelSource } {
  const named = payload.hook_event_name;
  if (typeof named === 'string' && named.length > 0) return { hook: named, source: 'payload' };
  if (platform === 'copilot-cli') {
    return { hook: inferCopilotCliHook(payload), source: 'inferred-from-payload-shape' };
  }
  const registered = argv[0];
  if (registered !== undefined && registered.length > 0) {
    return { hook: registered, source: 'hook-command' };
  }
  throw new Error(`Payload for ${platform} has no hook_event_name and no inference rule`);
}

/**
 * The `output.metadata` of an opencode plugin event. A `task` call names its
 * subagent's session there as `sessionId`, which no other event carries when
 * the subagent made no tool calls.
 */
function pluginMetadata(payload: Payload): Payload | undefined {
  const asObject = (value: unknown): Payload | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Payload)
      : undefined;
  return asObject(asObject(payload.output)?.metadata);
}

function collectValues(payloads: readonly Payload[], keys: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const payload of payloads) {
    for (const obj of [payload, pluginInput(payload), pluginMetadata(payload)]) {
      for (const key of keys) {
        const value = obj?.[key];
        if (typeof value === 'string' && value.length > 0) seen.add(value);
      }
    }
  }
  return [...seen];
}

function sessionPlaceholder(original: string, n: number): string {
  const prefix = /^[a-z]+_/.exec(original)?.[0] ?? '';
  return `${prefix}00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function callPlaceholder(original: string, n: number): string {
  const prefix = /^[a-z]+_/.exec(original)?.[0] ?? '';
  return `${prefix}fixture-call-${String(n).padStart(4, '0')}`;
}

function promptPlaceholder(n: number): string {
  return `fixture-prompt-${String(n).padStart(4, '0')}`;
}

function strayIdPlaceholder(n: number): string {
  return `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
}

function dashed(path: string): string {
  return path.split('/').join('-');
}

/** The same name with every character that is not a letter or digit a dash. */
function allDashed(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-');
}

function trimDir(dir: string | undefined): string[] {
  const trimmed = dir?.replace(/\/+$/, '');
  return trimmed !== undefined && trimmed.length > 1 ? [trimmed] : [];
}

function projectRoots(payloads: readonly Payload[], projectDir?: string): string[] {
  return withPrivateSpellings([...collectValues(payloads, ['cwd']), ...trimDir(projectDir)]);
}

/** Each directory and its macOS `/private`-less (or `/private`) spelling, longest first so the longer one replaces first. */
function withPrivateSpellings(dirs: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const cwd of dirs) {
    roots.add(cwd);
    if (cwd.startsWith('/private/')) roots.add(cwd.slice('/private'.length));
    else if (/^\/(?:tmp|var)\//.test(cwd)) roots.add(`/private${cwd}`);
  }
  return [...roots].sort((a, b) => b.length - a.length);
}

const TEMP_PARENT_PATTERN = /^\/(?:private\/)?(?:tmp|var\/folders)\/.+\/[^/]+$/;

/**
 * The directory a capture ran its project in, when that is a temp directory
 * with the other files of the capture (a tool's config home, say) beside it.
 * Paths into it are machine-specific and are not under the project root.
 */
function scratchParentRoots(payloads: readonly Payload[]): string[] {
  const roots = new Set<string>();
  for (const cwd of collectValues(payloads, ['cwd'])) {
    if (!TEMP_PARENT_PATTERN.test(cwd)) continue;
    const parent = cwd.slice(0, cwd.lastIndexOf('/'));
    roots.add(parent);
    if (parent.startsWith('/private/')) roots.add(parent.slice('/private'.length));
  }
  return [...roots].sort((a, b) => b.length - a.length);
}

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Payload).map(([k, v]) => [fn(k), mapStrings(v, fn)]),
    );
  }
  return value;
}

function assertNoLeak(payload: Payload, originals: readonly string[], homeDir: string): void {
  const text = JSON.stringify(payload);
  const problems = findLeaks(text, homeDir);
  for (const original of originals) if (text.includes(original)) problems.push(`id ${original}`);
  if (problems.length > 0) {
    throw new Error(`Capture still contains ${problems.join(', ')} after sanitizing`);
  }
}

export function sanitizeCaptures(
  captures: readonly RawCapture[],
  options: SanitizeOptions,
): SanitizedCapture {
  const parsed = captures.map((c) => JSON.parse(c.stdin) as Payload);
  const roots = projectRoots(parsed, options.projectDir);
  const sessionIds = collectValues(parsed, SESSION_ID_KEYS);
  const callIds = collectValues(parsed, CALL_ID_KEYS);
  const promptIds = collectValues(parsed, PROMPT_ID_KEYS);
  // Longest first: an id can embed another (a prompt id that starts with the
  // session id, an agent id that ends with a call id), and the outer one must
  // be replaced whole before the inner one is replaced inside it.
  const byLengthDesc = (pairs: (readonly [string, string])[]) =>
    pairs.sort(([a], [b]) => b.length - a.length);
  const sessionAndCallIds = byLengthDesc([
    ...sessionIds.map((id, i) => [id, sessionPlaceholder(id, i + 1)] as const),
    ...callIds.map((id, i) => [id, callPlaceholder(id, i + 1)] as const),
  ]);
  const replaceIds = (s: string, pairs: readonly (readonly [string, string])[]): string =>
    pairs.reduce((out, [original, placeholder]) => out.split(original).join(placeholder), s);
  // A prompt id after its first `#` names the agent that sent it (Qwen Code's
  // `<session>#<agent>#<n>`), so that part is kept, with its own ids replaced.
  const promptReplacement = (id: string, n: number): string => {
    const hash = id.indexOf('#');
    const suffix = hash < 0 ? '' : replaceIds(id.slice(hash), sessionAndCallIds);
    return `${promptPlaceholder(n)}${suffix}`;
  };
  const idReplacements = byLengthDesc([
    ...sessionAndCallIds,
    ...promptIds.map((id, i) => [id, promptReplacement(id, i + 1)] as const),
  ]);
  const originalIds = idReplacements.map(([original]) => original);
  // UUIDs a tool printed that no id key names, such as other sessions' files.
  const strayIds = new Map<string, string>();
  const strayPlaceholder = (uuid: string): string => {
    if (STRAY_PLACEHOLDER_PATTERN.test(uuid) || /^00000000-0000-4000-8000-/.test(uuid)) return uuid;
    if (!strayIds.has(uuid)) strayIds.set(uuid, strayIdPlaceholder(strayIds.size + 1));
    return strayIds.get(uuid)!;
  };

  const scratchRoots = scratchParentRoots(parsed);
  // Longest first, so a project inside the tool home (the GitHub Copilot app's worktrees under
  // `~/.copilot/repos/`) becomes the project, and a tool home inside the project the tool home.
  const pathRoots = [
    ...withPrivateSpellings(trimDir(options.toolHome)).map((r) => [r, FIXTURE_TOOL_HOME] as const),
    ...roots.map((r) => [r, FIXTURE_PROJECT_DIR] as const),
  ].sort(([a], [b]) => b.length - a.length);
  const accountName = accountNamePattern(options.homeDir, 'gi');
  const scrubPatterns = (options.scrubNames ?? []).map((name) => {
    // A name shorter than three letters would match inside ordinary words, and skipping it would
    // leave it in the fixture, so the capture has to be scrubbed by hand instead.
    if (name.length < 3) throw new Error(`Scrub name ${name} is too short to replace safely`);
    // The names are replaced after the paths, so one inside a placeholder would corrupt it.
    if (PLACEHOLDER_TEXT.includes(name.toLowerCase())) {
      throw new Error(`Scrub name ${name} appears in a fixture placeholder`);
    }
    return new RegExp(escapeRegExp(name), 'gi');
  });
  const scrubName = (s: string): string =>
    scrubPatterns.reduce((out, pattern) => out.replace(pattern, FIXTURE_ACCOUNT_NAME), s);
  // A tool that names a per-project directory after the project path, with
  // each `/` turned into `-` (Qwen Code's `projects/-tmp-work/chats`), or
  // every other character too (Claude Code's `projects/-tmp-a-b-work`). The
  // spellings keep each root's length, so they stay longest first.
  const dashedRoots = [...new Set(roots.flatMap((root) => [dashed(root), allDashed(root)]))];
  const dashedProject = dashed(FIXTURE_PROJECT_DIR);
  const scrub = (s: string): string => {
    let out = s;
    for (const [root, fixed] of pathRoots) out = out.split(root).join(fixed);
    for (const root of dashedRoots) out = out.split(root).join(dashedProject);
    for (const root of scratchRoots) out = out.split(root).join(FIXTURE_SCRATCH_DIR);
    if (options.homeDir.length > 1) out = out.split(options.homeDir).join(FIXTURE_HOME_DIR);
    if (accountName !== undefined) out = out.replace(accountName, FIXTURE_ACCOUNT_NAME);
    out = scrubName(out);
    out = replaceIds(out, idReplacements).replace(UUID_PATTERN, strayPlaceholder);
    // Times and ids a tool printed into its output, such as `ls -l` or `id`.
    out = out
      .replace(ISO_TIME_PATTERN, fixtureTimestampIso(0))
      .replace(LS_TIME_PATTERN, FIXTURE_LS_TIME);
    out = out.replace(new RegExp(USER_ID_PATTERN.source, 'g'), (m) => m.replace(/\d+$/, '<uid>'));
    return redactSecrets(out);
  };

  // A label taken from anything but the payload's own event name is what the fixture says.
  let hookLabelSource: HookLabelSource = 'payload';
  const events = parsed.map((payload, index): FixtureEvent => {
    const { hook, source } = hookFor(options.platform, payload, captures[index]!.argv);
    if (source !== 'payload') hookLabelSource = source;
    const clean = mapStrings(payload, scrub) as Payload;
    if (typeof clean.timestamp === 'number') clean.timestamp = fixtureTimestamp(index);
    else if (typeof clean.timestamp === 'string') clean.timestamp = fixtureTimestampIso(index);
    assertNoLeak(clean, originalIds, options.homeDir);
    return { hook, payload: clean };
  });

  const keep = hookEnvNamePattern(options.platform);
  const excluded = new Set(options.excludeEnvNames);
  const hookEnvNames = [...new Set(captures.flatMap((c) => c.envNames))]
    .filter((name) => keep.test(name) && !excluded.has(name))
    .map(scrubName)
    .sort();
  return {
    events,
    hookEnvNames,
    hookLabelSource,
  };
}
