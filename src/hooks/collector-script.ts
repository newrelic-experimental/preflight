#!/usr/bin/env node
/**
 * Hook collector script for Claude Code PreToolUse / PostToolUse /
 * PostToolUseFailure / PermissionRequest / PermissionDenied hooks.
 *
 * Called by Claude Code on every tool invocation. Reads the hook JSON from stdin,
 * extracts key fields, and appends a single JSONL line to the buffer file.
 *
 * Design constraints:
 *   - ~5ms in-process execution budget — must never slow Claude Code
 *   - No heavy imports (no core imports, no commander, no zod)
 *   - All errors caught silently — always exits 0
 *   - Config via env vars only (no file reads for config)
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, utimesSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { cutAtWord, redactSecrets, SECRET_KEY } from '../redaction-patterns.js';
import { resolveRecordContent } from '../record-content-gate.js';
import { CLAUDE_CODE_PLATFORM_NAME } from '../platforms/claude-code-adapter.js';
import { hookEventFromArg } from '../hook-subcommands.js';
import { canonicalPlatformName, ENGINE_ENV_KEYS } from '../platforms/platform-names.js';
import { UNATTRIBUTED_BREADCRUMB_WRITER } from '../platforms/types.js';
import {
  claimReport,
  hookSelfReportLine,
  isMcpErrorResult,
  releaseReport,
  SESSION_ID_RE,
  type HookReportCall,
} from './self-report.js';
import { breadcrumbRoot, breadcrumbWriter, isClaudeCodeHook } from './session-breadcrumbs.js';
import { appendToHookBuffer, LineWrittenError } from '../storage/hook-buffer.js';
import { mcpPrToolAction } from '../metrics/mcp-pr-tools.js';
import { classifyBash } from './bash-classifier.js';
import { parsePrRepo } from '../metrics/pr-ref.js';
import { mintToolUseId, takeMintedToolUseId } from './minted-tool-use-ids.js';

// ---------------------------------------------------------------------------
// Lightweight config (env vars only — no file reads)
// ---------------------------------------------------------------------------

const DEFAULT_STORAGE_DIR = resolve(homedir(), '.newrelic-preflight');

function getStorageDir(): string {
  return process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ?? DEFAULT_STORAGE_DIR;
}

/**
 * Resolve the per-session buffer path. Validates sessionId against
 * /^[a-zA-Z0-9_-]{1,128}$/ so a malicious session_id can't escape the storage
 * dir. When sessionId is missing or fails validation, falls back to
 * `buffer-unknown.jsonl` rather than the legacy shared `buffer.jsonl` — the
 * MCP no longer reads the shared path.
 *
 * `NEW_RELIC_AI_MCP_BUFFER_PATH` is honored verbatim when set (used by tests
 * and one-off configurations) and bypasses session-scoping.
 */
function getBufferPath(sessionId?: string): string {
  if (process.env.NEW_RELIC_AI_MCP_BUFFER_PATH !== undefined) {
    return process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
  }
  const storageDir = getStorageDir();
  const safeId =
    typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId) ? sessionId : 'unknown';
  return resolve(storageDir, `buffer-${safeId}.jsonl`);
}

// Cache only the file-read result to avoid repeated disk I/O on the hot path
// (~5ms budget per hook invocation) while keeping the env-var check dynamic
// so runtime changes in tests (and future dynamic config) are respected.
// This also eliminates the TOCTOU window between existsSync and readFileSync.
const HIGH_SECURITY_FROM_FILE: boolean = (() => {
  // Check new path first; fall back to legacy path during the migration window
  // (between upgrade and first server startup that runs migrateStoragePath).
  for (const dir of ['.newrelic-preflight', '.nr-ai-observe']) {
    try {
      const configPath = resolve(homedir(), dir, 'config.json');
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
        return config.highSecurity === true;
      }
    } catch {
      // Silently ignore config read errors
    }
  }
  return false;
})();

function getHighSecurity(): boolean {
  return process.env.NEW_RELIC_AI_HIGH_SECURITY === 'true' || HIGH_SECURITY_FROM_FILE;
}

function getRecordContent(): boolean {
  return resolveRecordContent(
    getHighSecurity(),
    process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT === 'true',
  );
}

const DEFAULT_MAX_CONTENT_LENGTH = 10_240;
const MIN_MAX_CONTENT_LENGTH = 256;
const MAX_MAX_CONTENT_LENGTH = 1_048_576;

// Clamps like envInt in src/config.ts. Not imported: config.ts pulls zod and the
// config loader into the plugin bundle.
export function getMaxContentLength(): number {
  const val = process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH;
  if (val === undefined) return DEFAULT_MAX_CONTENT_LENGTH;
  const parsed = parseInt(val, 10);
  if (Number.isNaN(parsed)) return DEFAULT_MAX_CONTENT_LENGTH;
  if (parsed < MIN_MAX_CONTENT_LENGTH) return MIN_MAX_CONTENT_LENGTH;
  if (parsed > MAX_MAX_CONTENT_LENGTH) return MAX_MAX_CONTENT_LENGTH;
  return parsed;
}

// These event names exist on only one platform, so the event itself names it.
const HOOK_EVENT_PLATFORM: Readonly<Record<string, string>> = {
  beforeshellexecution: 'cursor',
  aftershellexecution: 'cursor',
  beforemcpexecution: 'cursor',
  aftermcpexecution: 'cursor',
  beforereadfile: 'cursor',
  afterfileedit: 'cursor',
};

/**
 * Ambient stamping is deliberately limited to Claude Code, the only platform
 * whose hook-process env signal is verified; other platforms stamp via
 * explicit MCP_CLIENT in their generated hook commands.
 */
function detectStampPlatform(sessionId: unknown): string | undefined {
  for (const key of ENGINE_ENV_KEYS) {
    const name = canonicalPlatformName(process.env[key]);
    if (name !== undefined) return name;
  }
  if (isClaudeCodeHook(process.env, sessionId)) return CLAUDE_CODE_PLATFORM_NAME;
  return (process.env.MCP_CLIENT ?? process.env.NEW_RELIC_AI_PLATFORM) || undefined;
}

// ---------------------------------------------------------------------------
// Inline redaction (patterns shared with config.ts via ../redaction-patterns.js)
// ---------------------------------------------------------------------------

const MAX_REDACT_BYTES = 1_048_576; // 1 MB

// The classifier backtracks quadratically on long single-line commands, so the
// hook only classifies a command up to this length. A longer one carries no
// flags and the processor classifies its stored text, as it did before.
const MAX_CLASSIFY_CHARS = 16_384;

function bashCommandInput(command: string): Record<string, unknown> {
  if (command.length > MAX_CLASSIFY_CHARS) return { command: redact(command) };
  const { isDestructive, isNetwork } = classifyBash(command);
  return { command: redact(command), bashDestructive: isDestructive, bashNetwork: isNetwork };
}

function redact(value: string): string {
  // Truncate by byte count, not character count — 4-byte emoji chars would otherwise
  // allow up to 4 MB of content through the regex pass.
  let result = value;
  if (Buffer.byteLength(value, 'utf8') > MAX_REDACT_BYTES) {
    const buf = Buffer.from(value, 'utf8').subarray(0, MAX_REDACT_BYTES);
    const kept = buf.toString('utf8').replace(/�$/, ''); // drop any partial surrogate at cut point
    result = cutAtWord(value, kept.length);
  }
  return redactSecrets(result);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hashInput(input: unknown): string {
  const str = JSON.stringify(input) ?? '';
  return createHash('sha256').update(str).digest('hex').slice(0, 16);
}

function sizeOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

const TRUNCATED = '...[truncated]';

function truncate(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen) + TRUNCATED;
}

// Redacts each string, keys included, before JSON encoding, so an escape the encoding adds
// (\n, \u001b, \") cannot hide a secret from the pass, and before the cap, so the cut cannot shorten
// a secret below its pattern. A string is stored as itself and any other value as its JSON. Strings
// that start past the cap are replaced unread by the truncation marker; redaction can shorten what
// comes before them, so the marker can land inside the cap. Each string costs at least its length
// plus its two quotes. Values and keys each count toward their own cap, because serialization visits
// each kind in order. Keys that redact to the same text are numbered so no entry is dropped.
function recordedContent(value: unknown, maxLen: number): string {
  const budget = () => {
    let left = maxLen;
    return {
      left: () => left,
      redact: (text: string): string => {
        const kept = left > 0 ? redact(text) : TRUNCATED;
        left -= text.length + 2;
        return kept;
      },
    };
  };
  const values = budget();
  const names = budget();
  const content =
    typeof value === 'string'
      ? values.redact(value)
      : JSON.stringify(value, (_key, v: unknown) => {
          if (typeof v === 'string') return values.redact(v);
          if (v === null || typeof v !== 'object') return v;
          if (Array.isArray(v)) {
            return isPair(v) ? [v[0], hideNamed(v[1])] : hideArgs(v, values.left());
          }
          const pair = Object.entries(v).some(([k, x]) => PAIR_NAME.test(k) && namesSecret(x));
          const keys = new Set<string>();
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
              const base = names.redact(k);
              let key = base;
              for (let n = 2; keys.has(key); n++) key = `${base} (${n})`;
              keys.add(key);
              const named = namesSecret(k) || (pair && PAIR_VALUE.test(k));
              return [key, named ? hideNamed(x) : x];
            }),
          );
        });
  return truncate(content, maxLen);
}

const REDACTED = '[REDACTED]';
const isScalar = (x: unknown): x is string | number =>
  typeof x === 'string' || typeof x === 'number';

// A value is named by a secret when its key names one, when it is the value of a name/value or
// key/value pair whose name does, or when it is second in a two-element [name, value] array.
const namesSecret = (x: unknown): boolean => typeof x === 'string' && SECRET_KEY.test(x);
const PAIR_NAME = /^(?:name|key)$/i;
const PAIR_VALUE = /^value$/i;
// An array that starts with a flag is a command, which hideArgs reads.
const isPair = (v: unknown[]): boolean =>
  v.length === 2 && namesSecret(v[0]) && !String(v[0]).startsWith('-');

const hideAll = (x: unknown): unknown => {
  if (isScalar(x)) return REDACTED;
  if (Array.isArray(x)) return x.map(hideAll);
  if (x === null || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).map(([k, e]) => [k, hideAll(e)]));
};

// An object named by a secret is walked as usual, because a structured value such as an OAuth
// token response holds fields that are not secret. An array hides every string and number in it.
const hideNamed = (x: unknown): unknown =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? x : hideAll(x);

const SHELL_SPECIAL = /[\s"'\\$;|&()<>`#]/;

const shellWord = (arg: string): string =>
  arg !== '' && !SHELL_SPECIAL.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

// Redacting every prefix of the command is quadratic, so past this many prefix characters the
// remaining words are hidden unread.
const MAX_ARG_PROBE_CHARS = 262_144;

// A flag and its value can be separate strings, as in ["curl", "-u", "me:pw"].
function hideArgs(value: unknown[], room: number): unknown[] {
  const strings = value.flatMap((arg) => (isScalar(arg) ? [String(arg)] : []));
  if (strings.length < value.length) return value;
  // Strings that start past the cap are stored as the truncation marker, so they are not read.
  let count = 0;
  for (let left = room; count < strings.length && left > 0; count++) {
    if (typeof value[count] === 'string') left -= strings[count].length + 2;
  }
  const args = strings.slice(0, count);
  const words = args.map(shellWord);
  const command = words.join(' ');
  const hidden = redact(command);
  if (hidden === command) return value;
  const alone = args.map((arg) => shellWord(redact(arg)));
  // A word is matched whole, so a value that ends like [REDACTED] is not taken for the marker.
  let first = 0;
  for (let at = 0; hidden.startsWith(`${alone[first]} `, at); first++) {
    at += alone[first].length + 1;
  }
  let last = args.length - 1;
  for (let at = hidden.length; last > first && hidden.endsWith(` ${alone[last]}`, at); last--) {
    at -= alone[last].length + 1;
  }
  let [end, probed] = [-1, 0];
  return value.map((arg, j) => {
    if (j >= args.length) return arg;
    end += 1 + words[j].length;
    if (j === 0 || j < first || j > last) return arg;
    probed += end;
    if (probed > MAX_ARG_PROBE_CHARS) return REDACTED;
    return redact(command.slice(0, end)).endsWith(` ${alone[j]}`) ? arg : REDACTED;
  });
}

function countLines(text: string): number {
  if (text === '') return 0;
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith('\n') ? newlines : newlines + 1;
}

/** A content block carrying a `text` field — narrows before reading `.text`. */
function hasStringText(block: unknown): block is { text: string } {
  return (
    typeof block === 'object' &&
    block !== null &&
    'text' in block &&
    typeof (block as { text?: unknown }).text === 'string'
  );
}

// ---------------------------------------------------------------------------
// PPID + cwd breadcrumbs — let the MCP server learn its engine's session_id
//
// Claude Code spawns its MCP server and hook collector scripts as children of
// the same process; they share a PPID. The MCP can read its own process.ppid
// (= Claude Code's PID) and look up the matching session_id here.
//
// Some platforms interpose a shell between Claude Code and the hook collector
// that the ancestor-PID walk below doesn't reach (native Windows via Git
// Bash, for one) — there, the collector's ppid never matches the MCP's own
// process.ppid. writeCwdBreadcrumb() writes a second breadcrumb keyed by the
// sanitized project cwd instead, which the MCP server falls back to (via
// resolveFromCwd() in session-resolver.ts) only when the PPID lookup misses.
//
// Hot-path: every PreToolUse / PostToolUse hook runs this. The
// existsSync + content-equality short-circuit makes the steady state a single
// stat() and one read per breadcrumb — well under the ~5ms budget.
// ---------------------------------------------------------------------------

/**
 * Seam for unit tests: replace `readFile` to inject fake `/proc/<pid>/stat`
 * content without touching the real filesystem. Production code never sets this.
 * @internal
 */
export const _procFs = {
  readFile: (path: string): string => readFileSync(path, 'utf-8'),
};

/**
 * Returns an array starting with `startPpid` and appended with each successive
 * parent PID read from `/proc/<pid>/stat`, up to `maxDepth` levels deep.
 *
 * On non-Linux systems `/proc` is absent; the first read throws, the loop
 * breaks immediately, and the return value is `[startPpid]` — identical to
 * the pre-walk behaviour. On Linux with a direct parent relationship it also
 * returns `[startPpid]` because the parent's ppid will be ≤ 1 (or absent).
 *
 * The walk is needed on WSL2 with fish/bash hook-runners that interpose an
 * intermediate `sh` process: the MCP server's `process.ppid` is Claude's PID,
 * but the collector's `process.ppid` is the interposed shell. Writing the
 * breadcrumb at every ancestor ensures the server finds it at its own ppid.
 */
export function getLinuxAncestorPids(startPpid: number, maxDepth = 5): number[] {
  const pids: number[] = [startPpid];
  let pid = startPpid;
  for (let depth = 0; depth < maxDepth && pid > 1; depth++) {
    try {
      const stat = _procFs.readFile(`/proc/${pid}/stat`);
      // Format: "pid (comm) state ppid pgrp ..."
      // The comm field can contain spaces and parentheses; use lastIndexOf to
      // find the field-separator ')' reliably.
      const lastParen = stat.lastIndexOf(')');
      if (lastParen === -1) break;
      // After the last ')': " state ppid ..." — split on space, index [1] is ppid.
      const parentPid = parseInt(stat.slice(lastParen + 2).split(' ')[1] ?? '0', 10);
      if (!Number.isFinite(parentPid) || parentPid <= 1) break;
      if (pids.includes(parentPid)) break; // cycle guard
      pids.push(parentPid);
      pid = parentPid;
    } catch {
      break;
    }
  }
  return pids;
}

function touch(path: string): void {
  const now = new Date();
  try {
    utimesSync(path, now, now);
  } catch {}
}

/**
 * Files `sessionId` at `dir/name`. An unchanged breadcrumb is only touched, not
 * rewritten: resolveFromBreadcrumb() (session-resolver.ts) rejects a
 * breadcrumb older than the reading process's own start time, so an
 * actively-hooked session's breadcrumb must keep looking fresh across an MCP
 * server restart (same ppid, same session_id, content unchanged) or that
 * restart would permanently lose ppid-based resolution for the rest of the
 * session. A breadcrumb from a session that's over stops getting touched, so
 * it still goes stale and gets rejected as intended. The directory is created
 * only when the write finds it missing.
 */
function writeOrTouch(dir: string, name: string, sessionId: string): void {
  const path = resolve(dir, name);
  let current: string | undefined;
  try {
    current = readFileSync(path, 'utf-8').trim();
  } catch {}
  if (current === sessionId) {
    touch(path);
    return;
  }
  try {
    writeFileSync(path, sessionId, { mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, sessionId, { mode: 0o600 });
  }
}

function breadcrumbRoots(root: string, legacyRoot?: string): string[] {
  return legacyRoot === undefined ? [root] : [root, legacyRoot];
}

function writePpidBreadcrumb(sessionId: string, root: string, legacyRoot?: string): void {
  if (!SESSION_ID_RE.test(sessionId)) return;
  const ppid = process.ppid;
  if (typeof ppid !== 'number' || ppid <= 0) return;

  try {
    // Walk ancestor PIDs. On Linux this includes any intermediate shell
    // processes interposed by the hook runner. On macOS/Windows the array
    // has exactly one element (process.ppid) — identical to before.
    // pids[0] (direct ppid) is the authoritative slot — the MCP server uses
    // its own process.ppid for lookup. Ancestor slots are best-effort; concurrent
    // sessions sharing a common ancestor PID may overwrite each other there.
    const pids = getLinuxAncestorPids(ppid);

    for (const dir of breadcrumbRoots(root, legacyRoot)) {
      for (const pid of pids) {
        writeOrTouch(resolve(dir, 'session-by-ppid'), `${pid}.txt`, sessionId);
      }
    }
  } catch (err) {
    process.stderr.write(
      `[preflight-collector] Warning: cannot write PPID breadcrumb: ${String(err)}\n`,
    );
  }
}

function writeSessionIdBreadcrumb(sessionId: string, root: string): void {
  if (!SESSION_ID_RE.test(sessionId)) return;
  try {
    writeOrTouch(resolve(root, 'session-by-id'), `${sessionId}.txt`, sessionId);
  } catch {}
}

function writeCwdBreadcrumb(
  sessionId: string,
  cwd: string | undefined,
  root: string,
  legacyRoot?: string,
): void {
  if (!SESSION_ID_RE.test(sessionId)) return;
  if (typeof cwd !== 'string' || cwd.length === 0) return;

  // Same sanitization scheme as getTranscriptPath() above, so the MCP
  // server's resolveFromCwd() can derive an identical filename from its
  // own process.cwd() without any shared state beyond this convention.
  // Colons are also stripped (unlike getTranscriptPath) — a Windows drive
  // letter like "C:" left in the filename gets misinterpreted by
  // path.resolve() on win32 as a drive-relative path component rather than
  // a literal character, which can write/read outside this storage dir.
  const sanitizedCwd = cwd.replace(/[\\/:]/g, '-');

  try {
    for (const dir of breadcrumbRoots(root, legacyRoot)) {
      writeOrTouch(resolve(dir, 'session-by-cwd'), `${sanitizedCwd}.txt`, sessionId);
    }
  } catch (err) {
    process.stderr.write(
      `[preflight-collector] Warning: cannot write cwd breadcrumb: ${String(err)}\n`,
    );
  }
}

const UNKNOWN_ENGINE_MARKER = 'unknown-engine-warned';

/** True unless this install was already warned about exactly these names. */
function claimUnknownEngineWarning(storageDir: string, names: string): boolean {
  const marker = resolve(storageDir, UNKNOWN_ENGINE_MARKER);
  try {
    if (readFileSync(marker, 'utf-8') === names) return false;
  } catch {}
  try {
    mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, names, { mode: 0o600 });
  } catch {}
  return true;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_result?: unknown;
  tool_use_id?: string;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  error?: string;
  is_interrupt?: boolean;
  // Claude Code's docs (code.claude.com/docs/en/hooks.md) document agent_id
  // as present on every hook event fired inside a subagent call, and
  // agent_type there too plus on parent calls when the session runs with
  // --agent. A live dogfooding check on Claude Code v2.1.236 with a real
  // subagent spawn found neither; later installs do send agent_type.
  // Whichever is absent is backfilled downstream (backfillAgentId /
  // backfillAgentType in agent-partition.ts), which never overwrites a value
  // parsed here.
  agent_id?: string;
  agent_type?: string;
  // Qwen Code: `<session>#<agent>#<n>`, the agent part empty for the main
  // agent; see QWEN_MEMORY_AGENT_PROMPT_RE.
  prompt_id?: string;
  // PostToolUse/PostToolUseFailure (code.claude.com/docs/en/hooks.md): tool
  // execution time in milliseconds, excluding permission-prompt wait time and
  // PreToolUse hook execution — the number this collector's own pre/post
  // wall-clock delta (event-processor.ts's durationMs computation) can't
  // separate out on its own. Read below and preferred over that delta when
  // present and valid.
  //
  // The posttooluse/posttoolusefailure branches below are shared by every
  // platform using this uniform hook envelope (Kiro, Amazon Q, Droid, Codex,
  // VS Code Copilot — see ADAPTERS.md), so this field is read the same way
  // regardless of sender. Confirmed against Factory Droid's own hooks
  // reference that its PostToolUse payload carries no duration_ms at all, so
  // the wall-clock fallback applies cleanly there; not independently
  // confirmed for the others. If a platform other than Claude Code is later
  // found to send duration_ms with different semantics (e.g. including
  // permission-prompt wait), this generic read would need to become
  // platform-aware.
  duration_ms?: number;
  // StopFailure (code.claude.com/docs/en/hooks.md) reuses `error` above for its
  // closed error-type enum and adds these two free-text fields: error_details
  // ("when available", no strict type — string or an object to JSON.stringify)
  // and last_assistant_message (the raw API error text shown to the user, NOT
  // Claude's conversational output as it is for Stop/SubagentStop).
  error_details?: unknown;
  last_assistant_message?: string;
  denied_reason?: string;
  // InstructionsLoaded (code.claude.com/docs/en/hooks.md): fires each time a
  // CLAUDE.md or .claude/rules/*.md file is loaded into context, including
  // at session start (load_reason: 'session_start') — a moment no tool-call
  // heuristic can see, since eager loads happen with no visible Read call.
  // Reuses file_path (declared below for Cursor) for the loaded file's
  // absolute path.
  memory_type?: string;
  load_reason?: string;
  // PostModelSwitch (code.claude.com/docs/en/hooks.md): fires after the
  // session's model changes. requested_model is null for an automatic
  // change (source: 'auto') or absent entirely on older payload shapes.
  // Deliberately not capturing the cost-estimate fields (context_tokens,
  // prompt_cache_warm, cache_ttl, estimated_cache_write_usd, pricing) —
  // that's a richer cache-cost-forecast feature, out of scope here.
  from_model?: string;
  to_model?: string;
  requested_model?: string | null;
  // SessionStart (code.claude.com/docs/en/hooks.md): fires on every session.
  // `source` is always present (shared with PostModelSwitch's own `source`
  // above — same field name, same string type, distinguished by which hook
  // sent the payload); the four resume-cost fields only appear when source
  // is 'resume'/'fork' and the transcript already has a response (Claude
  // Code v2.1.251+). Not gated behind recordContent — source is a closed
  // enum and the rest are numbers/booleans, none of it free text.
  source?: string;
  seconds_since_last_response?: number;
  context_tokens?: number;
  prompt_cache_likely_expired?: boolean;
  estimated_cache_write_usd?: number;
  // UserPromptSubmit (code.claude.com/docs/en/hooks.md): the prompt text
  // submitted by the user. Only the leading slash token is captured as a
  // skill identifier (the same class as tool_input.skill on Skill calls);
  // no other prompt content is read.
  prompt?: string;
  // Cursor (https://cursor.com/docs/agent/hooks) sends a different field
  // vocabulary per hook type instead of the uniform tool_name/tool_input
  // Claude Code and Kiro use. conversation_id is Cursor's closest analog to
  // session_id, which Cursor sends only on sessionStart and sessionEnd.
  // command/file_path/content/edits are confirmed via a real JSON example from
  // Cursor's own team: https://blog.gitbutler.com/cursor-hooks-deep-dive
  conversation_id?: string;
  cursor_version?: string;
  command?: string;
  file_path?: string;
  content?: string;
  edits?: { old_string?: string; new_string?: string }[];
  // afterShellExecution's full terminal output and afterMCPExecution's tool
  // result, per https://cursor.com/docs/agent/hooks.
  output?: string;
  result_json?: string;
  // Antigravity (https://antigravity.google/docs/hooks, identical on
  // /docs/ide/hooks) sends no field naming which event fired at all — per
  // its Input/Output Contract both PreToolUse and PostToolUse payloads carry
  // `toolCall`/`stepIdx`; PostToolUse adds only an optional `error`
  // ("Empty if successful"). `conversationId` is Antigravity's closest
  // analog to session_id (never sends session_id, same situation as
  // Cursor's conversation_id).
  toolCall?: { name?: string; args?: Record<string, unknown> };
  stepIdx?: number;
  conversationId?: string;
  [key: string]: unknown;
}

// GitHub owner and repo names: letters, digits, `.`, `_` and `-`.
const GITHUB_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** The target of a GitHub MCP PR call (`owner`, `repo`, and for an update or
 *  merge `pullNumber`; see mcp-pr-tools.ts), as `prRepo` (`owner/repo`) and
 *  `prNumber` (digits). A value that isn't a plain name or number is dropped. */
function mcpPrInputMeta(
  input: Record<string, unknown>,
  action: ReturnType<typeof mcpPrToolAction>,
): Record<string, string> {
  const meta: Record<string, string> = {};
  const { owner, repo, pullNumber } = input;
  if (
    typeof owner === 'string' &&
    typeof repo === 'string' &&
    GITHUB_NAME_RE.test(owner) &&
    GITHUB_NAME_RE.test(repo)
  ) {
    meta.prRepo = `${owner}/${repo}`;
  }
  if (action !== 'create') {
    const number = typeof pullNumber === 'number' ? String(pullNumber) : pullNumber;
    if (typeof number === 'string' && /^[1-9]\d{0,8}$/.test(number)) meta.prNumber = number;
  }
  return meta;
}

/**
 * Copilot CLI sends the file of its `Read`, `Write` and `Edit` calls as `path`
 * where Claude Code sends `file_path`. Only those tools read it: `Glob` and
 * `Grep` send `path` too, as a search root, and that is not a file.
 */
function fileKeyFallback(meta: Record<string, unknown>, obj: Record<string, unknown>): void {
  if (meta.file_path === undefined && typeof obj.path === 'string') meta.file_path = obj.path;
}

/**
 * Extract only the metadata fields from tool_input that the tool-specific
 * parsers need. Full content strings are replaced with their lengths to
 * avoid writing sensitive data to the JSONL buffer on disk.
 */
function extractInputMeta(toolName: string, input: unknown): Record<string, unknown> | undefined {
  if (input === null || input === undefined || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  const meta: Record<string, unknown> = {};

  // Common field: file_path (Read, Write, Edit). VS Code Copilot hooks send
  // camelCase tool_input keys (filePath) per the hooks FAQ
  // (https://code.visualstudio.com/docs/copilot/customization/hooks).
  if (typeof obj.file_path === 'string') meta.file_path = obj.file_path;
  else if (typeof obj.filePath === 'string') meta.file_path = obj.filePath;

  const prAction = mcpPrToolAction(toolName);
  if (prAction !== undefined) Object.assign(meta, mcpPrInputMeta(obj, prAction));

  switch (toolName) {
    case 'Read':
    case 'view': // Copilot CLI repository-level hooks send the raw name
      fileKeyFallback(meta, obj);
      if (typeof obj.offset === 'number') meta.offset = obj.offset;
      if (typeof obj.limit === 'number') meta.limit = obj.limit;
      break;
    case 'Write':
    case 'create_file':
    case 'create':
    case 'write_file': {
      // VS Code Copilot and Qwen Code (`write_file`) — same `content` field
      // shape. Copilot CLI sends `file_text`.
      fileKeyFallback(meta, obj);
      const content = typeof obj.content === 'string' ? obj.content : obj.file_text;
      if (typeof content === 'string') {
        meta.contentLength = content.length;
        meta.lineCount = content.length > 0 ? countLines(content) : 0;
      }
      break;
    }
    // VS Code Copilot's find-and-replace edit tools. Field names are camelCase
    // (oldString/newString) per the hooks FAQ; tool names from toolNames.ts in
    // microsoft/vscode (extensions/copilot/src/extension/tools/common/).
    case 'replace_string_in_file': {
      const oldStr = obj.oldString;
      const newStr = obj.newString;
      if (typeof oldStr === 'string') {
        meta.oldStringLength = oldStr.length;
        meta.oldLineCount = oldStr.length > 0 ? countLines(oldStr) : 0;
      }
      if (typeof newStr === 'string') {
        meta.newStringLength = newStr.length;
        meta.newLineCount = newStr.length > 0 ? countLines(newStr) : 0;
        meta.isDelete = newStr.length === 0;
      }
      break;
    }
    // Each replacement names its own `filePath`. A call that edits one file
    // records it; one that spans several records none, since a call holds one
    // file path.
    case 'multi_replace_string_in_file':
      if (Array.isArray(obj.replacements)) {
        meta.replacementsCount = obj.replacements.length;
        const files = new Set(
          obj.replacements.map((r: unknown) =>
            r !== null && typeof r === 'object'
              ? (r as { filePath?: unknown }).filePath
              : undefined,
          ),
        );
        const [only] = files;
        if (files.size === 1 && typeof only === 'string' && only !== '') meta.file_path = only;
      }
      break;
    case 'run_in_terminal':
      if (typeof obj.command === 'string') Object.assign(meta, bashCommandInput(obj.command));
      if (typeof obj.explanation === 'string') meta.description = redact(obj.explanation);
      if (typeof obj.isBackground === 'boolean') meta.run_in_background = obj.isBackground;
      break;
    case 'Edit':
    case 'edit': {
      // Copilot CLI names the strings `old_str`/`new_str`.
      fileKeyFallback(meta, obj);
      const oldString = typeof obj.old_string === 'string' ? obj.old_string : obj.old_str;
      const newString = typeof obj.new_string === 'string' ? obj.new_string : obj.new_str;
      if (typeof oldString === 'string') {
        meta.oldStringLength = oldString.length;
        meta.oldLineCount = oldString.length > 0 ? countLines(oldString) : 0;
      }
      if (typeof newString === 'string') {
        meta.newStringLength = newString.length;
        meta.newLineCount = newString.length > 0 ? countLines(newString) : 0;
        meta.isDelete = newString.length === 0;
      }
      if (typeof obj.replace_all === 'boolean') meta.replace_all = obj.replace_all;
      break;
    }
    // Amazon Kiro. `read_file` sends {path, offset, limit} and `str_replace` sends
    // {path, oldStr, newStr, replace_all}; test/fixtures/platforms/kiro-ide holds
    // recordings of both. Two deltas from Claude Code worth noting: the file key
    // is `path`, not `file_path`, and the edit strings are `oldStr`/`newStr`, not
    // `old_string`/`new_string`.
    //
    // These are explicit cases rather than hoisting `path` into the
    // name-independent file_path block above, because Grep/Glob also send `path`
    // — there it means a search root, not a file, and promoting it to file_path
    // would misreport searches as file access for every platform.
    //
    // The recordings show absolute paths, but docs/ADAPTERS.md records
    // workspace-relative ones from an earlier install. That's fine for the
    // unique-file counting these fields feed, but don't assume either form
    // downstream.
    case 'read_file':
      if (typeof obj.path === 'string') meta.file_path = obj.path;
      if (typeof obj.offset === 'number') meta.offset = obj.offset;
      if (typeof obj.limit === 'number') meta.limit = obj.limit;
      break;
    // Kiro's `fs_write` sends {path, text}; Amazon Q Developer CLI's create sends
    // {command, path, file_text}. Only the length is kept, under the names Write
    // uses, so a file either creates counts as modified.
    case 'fs_write': {
      if (typeof obj.path === 'string') meta.file_path = obj.path;
      const created = typeof obj.text === 'string' ? obj.text : obj.file_text;
      if (typeof created === 'string') {
        meta.contentLength = created.length;
        meta.lineCount = created.length > 0 ? countLines(created) : 0;
      }
      break;
    }
    case 'str_replace': {
      if (typeof obj.path === 'string') meta.file_path = obj.path;
      const kiroOld = obj.oldStr;
      const kiroNew = obj.newStr;
      if (typeof kiroOld === 'string') {
        meta.oldStringLength = kiroOld.length;
        meta.oldLineCount = kiroOld.length > 0 ? countLines(kiroOld) : 0;
      }
      if (typeof kiroNew === 'string') {
        meta.newStringLength = kiroNew.length;
        meta.newLineCount = kiroNew.length > 0 ? countLines(kiroNew) : 0;
        meta.isDelete = kiroNew.length === 0;
      }
      if (typeof obj.replace_all === 'boolean') meta.replace_all = obj.replace_all;
      break;
    }
    // PowerShell is a real, first-party Claude Code tool on native Windows,
    // auto-enabled without Git Bash (code.claude.com/docs/en/tools-reference,
    // /setup, /env-vars) — same command/description/timeout/run_in_background
    // input shape as Bash.
    //
    // Kiro's shell tools send the same `command` string: `execute_bash` on
    // engine v3 and `shell` on engine v2 (recorded in test/fixtures/platforms/
    // kiro-cli and kiro-cli-v2). Only `command` is read; the background-run
    // field is named differently across Kiro versions, so it is not depended on.
    case 'Bash':
    case 'bash': // Copilot CLI repository-level hooks send the raw name
    case 'PowerShell':
    case 'execute_bash':
    case 'shell':
    case 'exec': // Devin (recorded in test/fixtures/platforms/devin-cli and devin-desktop)
    case 'run_shell_command': // Qwen Code (recorded in test/fixtures/platforms/qwen-code)
      if (typeof obj.command === 'string') Object.assign(meta, bashCommandInput(obj.command));
      if (typeof obj.description === 'string') meta.description = redact(obj.description);
      if (typeof obj.timeout === 'number') meta.timeout = obj.timeout;
      if (typeof obj.run_in_background === 'boolean')
        meta.run_in_background = obj.run_in_background;
      break;
    case 'Grep':
    case 'grep_search': // Qwen Code
      if (typeof obj.pattern === 'string') meta.pattern = obj.pattern;
      if (typeof obj.path === 'string') meta.path = obj.path;
      if (typeof obj.output_mode === 'string') meta.output_mode = obj.output_mode;
      break;
    case 'Glob':
    case 'glob': // Copilot CLI repository-level hooks
      if (typeof obj.pattern === 'string') meta.pattern = obj.pattern;
      if (typeof obj.path === 'string') meta.path = obj.path;
      break;
    case 'Agent':
    case 'task': // Copilot CLI repository-level hooks
    case 'agent': // Qwen Code
      if (typeof obj.description === 'string') meta.description = obj.description;
      if (typeof obj.subagent_type === 'string') meta.subagent_type = obj.subagent_type;
      if (typeof obj.prompt === 'string') meta.promptLength = obj.prompt.length;
      if (typeof obj.run_in_background === 'boolean')
        meta.run_in_background = obj.run_in_background;
      if (typeof obj.name === 'string') meta.name = obj.name;
      if (typeof obj.team_name === 'string') meta.team_name = obj.team_name;
      if (typeof obj.isolation === 'string') meta.isolation = obj.isolation;
      if (typeof obj.model === 'string') meta.model = obj.model;
      break;
    // Kiro's subagent tools, recorded from live hook payloads. Neither sends a
    // `description`; the short statement of what the call is for stands in
    // (`explanation` on the V3 engine, `__tool_use_purpose` on V2). The prompt
    // or task text is not kept in the metadata, only its length. With content
    // recording on, the whole tool_input is stored as inputContent regardless.
    case 'invoke_sub_agent':
      if (typeof obj.explanation === 'string') meta.description = redact(obj.explanation);
      if (typeof obj.prompt === 'string') meta.promptLength = obj.prompt.length;
      if (typeof obj.name === 'string') meta.name = obj.name;
      break;
    case 'subagent':
      if (typeof obj.__tool_use_purpose === 'string')
        meta.description = redact(obj.__tool_use_purpose);
      if (typeof obj.task === 'string') meta.promptLength = obj.task.length;
      break;
    case 'AskUserQuestion':
      if (Array.isArray(obj.questions)) meta.questions = new Array(obj.questions.length);
      break;
    case 'TaskCreate':
      if (typeof obj.subject === 'string') meta.subject = obj.subject;
      break;
    case 'TaskUpdate':
      if (typeof obj.taskId === 'string') meta.taskId = obj.taskId;
      if (typeof obj.status === 'string') meta.status = obj.status;
      if (typeof obj.subject === 'string') meta.subject = obj.subject;
      break;
    // Copilot CLI and the GitHub Copilot app send the same input under a lowercase
    // `skill` (recorded in test/fixtures/platforms/copilot-app/skill-load.json).
    // opencode's `skill` tool names the skill as `name`, which its plugin snippet
    // forwards unchanged (recorded in test/fixtures/platforms/opencode/skill-load.json).
    case 'Skill':
    case 'skill':
      // Capped because it becomes a per-skill map key and an NR facet downstream.
      if (typeof obj.skill === 'string') meta.skill = obj.skill.slice(0, 128);
      else if (typeof obj.name === 'string') meta.skill = obj.name.slice(0, 128);
      if (typeof obj.args === 'string') meta.argsLength = obj.args.length;
      break;
    // Kiro CLI 3.10.2 (V3 engine) loads a skill, and an auto-included steering
    // file, through `disclose_context` with `tool_input: {"name": "<name>"}`
    // (hook payloads captured live; https://kiro.dev/docs/skills/). The name
    // alone cannot tell the two apart, so it is kept as `skill` here and only
    // becomes a skill name when the response confirms a skill load.
    case 'disclose_context':
      if (typeof obj.name === 'string') meta.skill = obj.name.slice(0, 128);
      break;
    // Kiro CLI 3.14.0 and Kiro IDE 1.7.76 read a Power's skill through
    // `kiro_powers` with `{"powerName", "action": "readSkill", "skillName"}`,
    // and its steering files with `action: "readSteering"` (hook payloads
    // captured live, kiro-cli/ and kiro-ide/power-skill-and-steering-load.json
    // under test/fixtures/platforms).
    // The skill is kept as `<power>:<skill>`, the form a plugin skill takes,
    // each part capped so a long power name never cuts off the skill's.
    case 'kiro_powers':
      if (
        obj.action === 'readSkill' &&
        typeof obj.powerName === 'string' &&
        obj.powerName !== '' &&
        typeof obj.skillName === 'string' &&
        obj.skillName !== ''
      ) {
        meta.skill = `${obj.powerName.slice(0, 63)}:${obj.skillName.slice(0, 64)}`;
      }
      break;
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}

// `https://<host>/<owner>/<repo>/pull/<N>`: what `gh pr create` prints on
// success and what an MCP create_pull_request result carries as html_url.
const PR_URL_RE = /https?:\/\/([^\s"'/]+)\/([^\s"'/]+)\/([^\s"'/]+)\/pull\/(\d{1,9})\b/g;
// gh answers a create on a branch that already has an open PR with
// `a pull request for branch "x" into branch "y" already exists:` and that PR's
// URL on the next line, then exits 1. A pipe or `;`/`||` chain can turn the
// command line's exit into 0, so that PR is skipped here instead. The wording
// is a format string compiled into gh, not a translated message.
const GH_PR_EXISTS_RE = /already exists:[ \t]*\r?\n[ \t]*(https?:\/\/\S+)/g;
const GH_PR_CREATE_RE = /(?:^|[\s;&|(])gh\s+pr\s+create\b/;

/** The PR named by the PR URLs in a tool's output text, as its number and
 *  (when the host, owner and repo are plain names) its lowercased `owner/repo`
 *  (`host/owner/repo` off github.com), or undefined when they name none or
 *  several, since then the created one is unknown (a second create, or a `gh
 *  pr comment` URL on another PR). The PR gh's `already exists:` line
 *  names is the one a failed create found, not one it made, so that URL and
 *  every later mention of the same PR (a following `gh pr view`) are skipped;
 *  a mention before the line stays, since an earlier create may have made it.
 *  The same owner, repo and number on two hosts are two PRs. Only these leave this function; the output itself is
 *  never kept. */
function findCreatedPr(
  output: Record<string, unknown> | unknown[],
  readCopilotText = false,
): { createdPrNumber: string; createdPrRepo?: string } | undefined {
  const texts: string[] = [];
  if (readCopilotText && !Array.isArray(output)) {
    const text = output.text_result_for_llm ?? output.textResultForLlm;
    if (typeof text === 'string') texts.push(text);
  }
  const blocks = Array.isArray(output) ? output : output.content;
  if (!Array.isArray(output) && typeof output.stdout === 'string') texts.push(output.stdout);
  if (Array.isArray(blocks)) {
    for (const block of blocks) if (hasStringText(block)) texts.push(block.text);
  }
  const prs = new Map<string, { createdPrNumber: string; createdPrRepo?: string }>();
  const prKey = (hostPort: string, owner: string, repo: string, number: string): string =>
    `${hostPort.replace(/:\d+$/, '')}/${owner}/${repo}#${number}`.toLowerCase();
  for (const text of texts) {
    const failedAt = new Map<string, number>();
    for (const exists of text.matchAll(GH_PR_EXISTS_RE)) {
      for (const [, hostPort, owner, repo, number] of exists[1]!.matchAll(PR_URL_RE)) {
        const key = prKey(hostPort!, owner!, repo!, number!);
        if (!failedAt.has(key)) failedAt.set(key, exists.index);
      }
    }
    for (const match of text.matchAll(PR_URL_RE)) {
      const [, hostPort, owner, repo, createdPrNumber] = match;
      const key = prKey(hostPort!, owner!, repo!, createdPrNumber!);
      if (match.index >= (failedAt.get(key) ?? Infinity)) continue;
      // gh names a host without its port.
      const host = hostPort!.replace(/:\d+$/, '');
      const createdPrRepo = parsePrRepo(`${host}/${owner}/${repo}`);
      prs.set(key, {
        createdPrNumber: createdPrNumber!,
        ...(createdPrRepo !== undefined && { createdPrRepo }),
      });
    }
  }
  return prs.size === 1 ? [...prs.values()][0] : undefined;
}

// Copilot CLI ends a finished shell command's result text with
// `<shellId: N completed with exit code M>` (recorded on 1.0.125 for exit codes
// 0, 3 and 137, under both hooks files). A command still running at its wait
// limit, and a background start, print other lines with no exit code, so they
// match nothing here and record none.
const COPILOT_SHELL_EXIT_RE = /<shellId: [^\s>]+ completed with exit code (\d{1,3})>\s*$/;

const QUOTED_SPAN_RE = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

// Programs whose exit 1 means "no match", "differs" or "false" rather than an
// error. Claude Code records that exit as an ordinary result, not a failure.
const EXIT_ONE_IS_ANSWER = new Set(['grep', 'egrep', 'fgrep', 'rg', 'diff', 'test', '[']);

/** Whether an exit code is a failure for the shell command that returned it. A
 *  pipeline or `&&`/`;` list exits with its last command, so that one decides;
 *  a command that cannot be read this way counts as a failure. */
function isShellFailure(exitCode: number, command: unknown): boolean {
  if (exitCode === 0) return false;
  if (exitCode !== 1 || typeof command !== 'string') return true;
  // Quoted text is blanked first, so a `|`, `;` or `&&` inside a search pattern is not a separator.
  const unquoted = command.replace(QUOTED_SPAN_RE, '""');
  const last = unquoted.split(/&&|\|\||;|\||\n/).pop() ?? '';
  const words = last.trim().split(/\s+/);
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const program = (words[0] ?? '').split('/').pop() ?? '';
  return !EXIT_ONE_IS_ANSWER.has(program);
}

/** The exit code a Kiro shell call reports in `tool_response_details.result.exit_code`, or undefined. */
function kiroShellExitCode(toolName: string, details: unknown): number | undefined {
  if (toolName !== 'execute_bash') return undefined;
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const result = (details as Record<string, unknown>).result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const code = (result as Record<string, unknown>).exit_code;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

/**
 * The whole result VS Code agent hooks send in place of a tool's output when
 * the user clicks Skip at the approval prompt (VS Code 1.146.0, recorded in
 * `test/fixtures/platforms/copilot-vscode/denied-shell.json`).
 */
const VSCODE_SKIPPED_TOOL_RESULT =
  'The user chose to skip the tool call, they want to proceed without running it';

/** True for a PostToolUse VS Code sent for a call the user skipped, which the processor can pair by id. */
function isVsCodeSkippedCall(data: HookInput): boolean {
  return (
    data.tool_response === VSCODE_SKIPPED_TOOL_RESULT &&
    typeof data.tool_use_id === 'string' &&
    data.tool_use_id !== ''
  );
}

/** The exit code Copilot CLI states in a shell result's text, or undefined. */
function copilotShellExitCode(toolName: string, response: unknown): number | undefined {
  if (toolName !== 'Bash' && toolName !== 'bash') return undefined;
  if (response === null || typeof response !== 'object' || Array.isArray(response))
    return undefined;
  const obj = response as Record<string, unknown>;
  const text = obj.text_result_for_llm ?? obj.textResultForLlm;
  if (typeof text !== 'string') return undefined;
  const match = COPILOT_SHELL_EXIT_RE.exec(text);
  return match === null ? undefined : Number(match[1]);
}

// Devin ends every `exec` result's output with its own `Exit code: N` line,
// after the command's output, and reports `success: true` whatever the code.
const DEVIN_SHELL_EXIT_RE = /\nExit code: (\d{1,3})\s*$/;

/** The exit code Devin states at the end of an `exec` result's output, or undefined. */
function devinShellExitCode(toolName: string, response: unknown): number | undefined {
  if (toolName !== 'exec') return undefined;
  if (response === null || typeof response !== 'object' || Array.isArray(response))
    return undefined;
  const output = (response as Record<string, unknown>).output;
  if (typeof output !== 'string') return undefined;
  const match = DEVIN_SHELL_EXIT_RE.exec(output);
  return match === null ? undefined : Number(match[1]);
}

// Qwen Code states a shell command's exit code as an `Exit Code: N` line
// followed by `Signal:`, after the command's output, in `llmContent` on
// success and in `error` on failure (recorded in
// test/fixtures/platforms/qwen-code). The shell tool in Qwen Code 0.31.1's npm
// package can append a commit-attribution note after those lines, so the last
// such line is read rather than the end of the text.
const QWEN_SHELL_EXIT_RE = /\nExit Code: (\d{1,3})\nSignal: /g;

/** The exit code a Qwen Code `run_shell_command` result or error text states, or undefined. */
function qwenShellExitCode(toolName: string, text: unknown): number | undefined {
  if (toolName !== 'run_shell_command' || typeof text !== 'string') return undefined;
  const last = [...text.matchAll(QWEN_SHELL_EXIT_RE)].pop();
  return last === undefined ? undefined : Number(last[1]);
}

/**
 * Extract only the metadata fields from tool_response that the tool-specific
 * parsers need.
 */
function extractOutputMeta(
  toolName: string,
  output: unknown,
  input?: unknown,
): Record<string, unknown> | undefined {
  // Kiro answers a skill load, a Power's included, with a plain string that
  // begins `Skill directory: <path>`; a steering load's string has no such
  // line. Only that yes/no leaves here, never the text, which is the skill's body.
  if (
    (toolName === 'disclose_context' || toolName === 'kiro_powers') &&
    typeof output === 'string'
  ) {
    return output.startsWith('Skill directory: ') ? { skillLoaded: true } : undefined;
  }
  if (output === null || output === undefined || typeof output !== 'object') return undefined;
  const obj = output as Record<string, unknown>;

  if (mcpPrToolAction(toolName) === 'create') {
    return findCreatedPr(output as Record<string, unknown> | unknown[]);
  }

  if (toolName === 'Bash' || toolName === 'bash') {
    const meta: Record<string, unknown> = {};
    if (typeof obj.exitCode === 'number') {
      meta.exitCode = obj.exitCode;
    } else if (typeof obj.exitCode === 'string') {
      const parsed = Number(obj.exitCode);
      if (!Number.isNaN(parsed)) meta.exitCode = parsed;
    }
    const command =
      input !== null && typeof input === 'object'
        ? (input as Record<string, unknown>).command
        : undefined;
    if (typeof command === 'string' && GH_PR_CREATE_RE.test(command)) {
      // A failed `gh pr create` for a branch with an open PR prints that PR's
      // URL too, and Copilot reports it as a successful result, so its text
      // counts only when it states exit code 0.
      Object.assign(meta, findCreatedPr(obj, copilotShellExitCode(toolName, obj) === 0));
    }
    if (Object.keys(meta).length > 0) return meta;
  }

  if (toolName === 'Edit') {
    const meta: Record<string, unknown> = {};
    if (typeof obj.success === 'boolean') meta.editSuccess = obj.success;
    if (typeof obj.error === 'string') meta.editError = obj.error.slice(0, 200);
    if (typeof obj.matched === 'boolean') meta.editMatched = obj.matched;
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  if (toolName === 'Grep') {
    const meta: Record<string, unknown> = {};
    if (typeof obj.matchCount === 'number') meta.grepMatchCount = obj.matchCount;
    else if (Array.isArray(obj.matches)) meta.grepMatchCount = obj.matches.length;
    else if (Array.isArray(obj.results)) meta.grepMatchCount = obj.results.length;
    if (Array.isArray(obj.content)) {
      let lineCount = 0;
      for (const block of obj.content) {
        if (hasStringText(block)) {
          lineCount += countLines(block.text);
        }
      }
      if (lineCount > 0) meta.grepResultLines = lineCount;
    }
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  if (toolName === 'Agent') {
    const meta: Record<string, unknown> = {};
    if (typeof obj.completed === 'boolean') meta.agentCompleted = obj.completed;
    if (typeof obj.interrupted === 'boolean') meta.agentInterrupted = obj.interrupted;
    if (typeof obj.result === 'string') meta.agentResultLength = obj.result.length;
    else if (typeof obj.message === 'string') meta.agentResultLength = obj.message.length;
    else if (Array.isArray(obj.content)) {
      let totalLen = 0;
      for (const block of obj.content) {
        if (hasStringText(block)) {
          totalLen += block.text.length;
        }
      }
      if (totalLen > 0) meta.agentResultLength = totalLen;
    }
    if (typeof obj.agentId === 'string') meta.spawnedAgentId = obj.agentId;
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  return undefined;
}

let stderrSinkInstalled = false;

/**
 * GitHub Copilot CLI sends a different payload from a hooks file in the
 * repository (`.github/hooks/`) than from one in `~/.copilot/hooks/`: camelCase
 * fields and no event name. Rewrites it onto the fields the shared pipeline
 * reads and returns the event it infers from which fields are present. Returns
 * `data` unchanged when the payload names its event or is not this shape.
 * Session events carry no tool field, so they are read only when the engine
 * stamp is `copilot`.
 */
function normalizeCopilotCliPayload(data: HookInput, isCopilotEngine: boolean): HookInput {
  if (data.hook_event_name !== undefined) return data;
  const raw = data as Record<string, unknown>;
  const hasTool = typeof raw.toolName === 'string';
  if (!hasTool && !(isCopilotEngine && typeof raw.sessionId === 'string')) return data;
  let hook: string | undefined;
  if (hasTool) {
    hook =
      'error' in raw ? 'PostToolUseFailure' : 'toolResult' in raw ? 'PostToolUse' : 'PreToolUse';
  } else if ('prompt' in raw) hook = 'UserPromptSubmit';
  else if ('source' in raw) hook = 'SessionStart';
  else if ('reason' in raw) hook = 'SessionEnd';
  if (hook === undefined) return data;
  return {
    ...data,
    hook_event_name: hook,
    session_id: raw.sessionId as string,
    ...(hasTool && {
      tool_name: raw.toolName as string,
      tool_input: raw.toolArgs,
      tool_result: raw.toolResult,
      tool_use_id: raw.toolCallId as string | undefined,
    }),
  };
}

// Qwen Code's background memory agents run under the user's session, and their
// calls are not the user's work. Only `prompt_id` (`<session>#<name>-<8 hex>#<n>`)
// marks them. The names are the `runForkedAgent` calls in Qwen Code 0.31.1's npm
// package; see docs/ADAPTERS.md, Qwen Code. Not gated on the engine env: an
// unstamped Qwen hook would then record them, and no other engine sends a
// `prompt_id` of this shape.
const QWEN_MEMORY_AGENT_PROMPT_RE =
  /#managed-(?:auto-memory-(?:dreamer|extractor|remember)|memory-metadata-migrator|user-memory-dreamer)-[0-9a-f]{8}#\d+$/;

// Cursor fires no pre for these, so their post has no minted id to take.
const POST_ONLY_EVENTS: ReadonlySet<string> = new Set(['beforereadfile', 'afterfileedit']);

/**
 * @param cliEvent The hook command's first argument (`process.argv[2]`), if
 *   any. Only consulted for Antigravity, whose payloads never name their own
 *   event — see isAntigravityPre below. Every other platform's payload names
 *   its event, and this argument is ignored for them.
 */
function processHook(raw: string, cliEvent?: string): void {
  let data: HookInput;
  try {
    data = JSON.parse(raw) as HookInput;
  } catch {
    return; // Malformed JSON — skip silently
  }
  data = normalizeCopilotCliPayload(
    data,
    ENGINE_ENV_KEYS.some((key) => canonicalPlatformName(process.env[key]) === 'copilot'),
  );
  if (typeof data.prompt_id === 'string' && QWEN_MEMORY_AGENT_PROMPT_RE.test(data.prompt_id)) {
    return;
  }

  // Cursor (https://cursor.com/docs/agent/hooks) sends session_id only on
  // sessionStart and sessionEnd, equal to conversation_id, its closest analog
  // (one per chat, like a Claude Code session).
  // Antigravity (https://antigravity.google/docs/hooks) never sends
  // session_id either — conversationId (camelCase, Antigravity's own field
  // name) is its closest analog, same role conversation_id plays for Cursor.
  const sessionId = data.session_id ?? data.conversation_id ?? data.conversationId;

  // Drop a PPID breadcrumb at the very top so the MCP server can resolve its
  // engine's session_id without an env-var or initialize-payload extension.
  // The function itself is a no-op when sessionId is missing or invalid, and
  // short-circuits if the breadcrumb is already current. Cursor's
  // conversation_id is deliberately excluded here — there is no confirmed
  // evidence that Cursor's own MCP-server child process shares Claude Code's
  // ancestry-based session-resolution model, so extending this to
  // conversation_id would be a guess, not a fix.
  if (typeof data.session_id === 'string' && data.session_id.length > 0) {
    const writer = breadcrumbWriter(process.env, data.session_id, data.cursor_version);
    const storageDir = process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ?? DEFAULT_STORAGE_DIR;
    if (writer === UNATTRIBUTED_BREADCRUMB_WRITER) {
      const unknownNames = ENGINE_ENV_KEYS.filter(
        (key) => process.env[key] && canonicalPlatformName(process.env[key]) === undefined,
      )
        .map((key) => `${key}=${JSON.stringify(process.env[key])}`)
        .join(', ');
      if (unknownNames.length > 0 && claimUnknownEngineWarning(storageDir, unknownNames)) {
        process.stderr.write(
          `[preflight-collector] Warning: ${unknownNames} names no engine Preflight knows; filing the session breadcrumb as unattributed\n`,
        );
      }
    }
    const tagged = breadcrumbRoot(storageDir, writer);
    writeSessionIdBreadcrumb(data.session_id, tagged);
    writePpidBreadcrumb(data.session_id, tagged, storageDir);
    writeCwdBreadcrumb(data.session_id, data.cwd, tagged, storageDir);
  }

  // Claude Code sends PascalCase hook names ('PreToolUse'); Kiro sends
  // lower-camelCase ('preToolUse') per https://kiro.dev/docs/cli/hooks.
  // Normalize case so both are recognized without hard-coding per-platform
  // spellings here (this file intentionally has no platform-adapter import —
  // see the file's own "no heavy imports" design constraint).
  const eventName = data.hook_event_name?.toLowerCase();
  const toolName = data.tool_name ?? 'unknown';
  const timestamp = Date.now();
  const recordContent = getRecordContent();
  const maxContentLen = getMaxContentLength();

  // Gemini CLI (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md,
  // "Strict JSON requirements") requires hook stdout to be either empty
  // (treated as a parse failure that falls back to a warning + "Allow") or
  // valid JSON — every one of its own example hooks prints "{}" even for
  // pure side-effect hooks. No other platform reads this collector's
  // stdout, so this check is scoped to Gemini CLI only.
  const isGeminiCli = ENGINE_ENV_KEYS.some(
    (key) => canonicalPlatformName(process.env[key]) === 'gemini-cli',
  );

  // Antigravity (https://antigravity.google/docs/hooks#inputoutput-contract)
  // sends no field naming which event fired, and both PreToolUse and
  // PostToolUse carry `toolCall` and `stepIdx`, so payload shape cannot tell
  // them apart (#793). hooks.json registers a separate `command` per event,
  // so the documented setup (docs/ADAPTERS.md) passes the event name as the
  // command's argument: `preflight-collector PreToolUse` / `PostToolUse`.
  // Without that argument (a hooks.json written before #793), the only
  // PostToolUse-specific key is the optional `error`, so its presence is the
  // fallback. A successful PostToolUse that omits `error` is then misread as
  // PreToolUse — the reason the argument is required in the setup docs.
  // Hoisted once so the dispatch branch below and the required-stdout-reply
  // block further down can never diverge on which event they think this is,
  // same precedent as isGeminiCli above.
  const isAntigravityShape =
    data.hook_event_name === undefined &&
    (data.toolCall !== undefined || typeof data.stepIdx === 'number');
  const agyCliEvent = hookEventFromArg(cliEvent);
  const isAntigravityPost =
    isAntigravityShape &&
    (agyCliEvent === 'PostToolUse' ||
      (agyCliEvent !== 'PreToolUse' && (data.error !== undefined || data.toolCall === undefined)));
  const isAntigravityPre = isAntigravityShape && !isAntigravityPost;
  // Both Antigravity branches spread this, so a pre and its post agree on
  // whether they carry a toolUseId: HookEventProcessor pairs a post by its
  // toolUseId whenever it has one, and a pre without one is keyed by a UUID.
  // stepIdx counts within one conversation, so the id leads with the
  // conversation to stay unique for an engine that drains several.
  const agyToolUseId =
    typeof data.stepIdx === 'number'
      ? { toolUseId: sessionId ? `${sessionId}:${data.stepIdx}` : String(data.stepIdx) }
      : {};

  let event: Record<string, unknown>;
  let selfReportCall: HookReportCall | undefined;

  if (eventName === 'pretooluse') {
    event = {
      mode: 'pre' as const,
      tool: toolName,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input),
    };

    // Store only the metadata fields needed for tool-specific parsing
    const inputMeta = extractInputMeta(toolName, data.tool_input);
    if (inputMeta !== undefined) event.toolInput = inputMeta;

    if (recordContent && data.tool_input !== undefined) {
      event.inputContent = recordedContent(data.tool_input, maxContentLen);
    }
  } else if (eventName === 'posttooluse' && isVsCodeSkippedCall(data)) {
    // The tool never ran, so this completes the pre as a denial, the same
    // record a Claude Code PermissionDenied produces.
    event = {
      mode: 'permission_denied' as const,
      tool: toolName,
      timestamp,
      deniedReason: VSCODE_SKIPPED_TOOL_RESULT,
    };
  } else if (eventName === 'posttooluse') {
    // Claude Code generally signals tool failure via a separate
    // PostToolUseFailure event, so hardcoding true here was historically
    // almost always safe — with one known exception: Claude Code's own Edit
    // tool sets tool_response.success: false (see extractOutputMeta's Edit
    // case below, which has always read this into toolOutput.editSuccess)
    // when a find-and-replace doesn't match. Kiro and Amazon Q Developer CLI
    // both use this single postToolUse event for both outcomes and set
    // tool_response.success: false on failure (confirmed identical shape:
    // https://kiro.dev/docs/cli/hooks and
    // https://github.com/aws/amazon-q-developer-cli/blob/main/docs/hooks.md).
    // Reading tool_response.success here (defaulting to true when absent)
    // both fixes Kiro/Amazon Q and intentionally unifies the top-level
    // success/ToolCallRecord.success signal with the existing
    // toolOutput.editSuccess signal for Claude Code's own no-match Edit case
    // — a no-match edit is a genuine failure worth surfacing to
    // anti-pattern/task-completion metrics, not a behavior to special-case
    // away.
    // GitHub Copilot CLI sends the tool's result under `tool_result`, not
    // `tool_response`, with a `result_type` string rather than a `success`
    // boolean. Its hooks reference fires postToolUse only after a tool
    // succeeds and postToolUseFailure after it fails, so `result_type` is
    // 'success' here unless another postToolUse hook rewrites the result to
    // 'failure', in which case postToolUseFailure fires next
    // (docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference#hook-events).
    // Without this alias every Copilot CLI tool call recorded outputSize 0,
    // no output metadata, and success: true unconditionally.
    const toolResponse = data.tool_response ?? data.tool_result;
    const responseObj =
      toolResponse !== null && typeof toolResponse === 'object' && !Array.isArray(toolResponse)
        ? (toolResponse as Record<string, unknown>)
        : undefined;
    const responseSuccess =
      responseObj === undefined
        ? undefined
        : responseObj.success !== undefined
          ? responseObj.success
          : responseObj.result_type !== undefined
            ? responseObj.result_type !== 'failure'
            : undefined;
    // Kiro IDE sends the outcome of every call as `tool_response_details.success`
    // beside a `tool_response` that is plain text, so a failed read arrives as an
    // ordinary post. Kiro CLI engine v3 sends it from 3.12.1 on; engine v2
    // sends none and keeps the default.
    const details = data.tool_response_details;
    const detailsSuccess =
      details !== null && typeof details === 'object' && !Array.isArray(details)
        ? (details as Record<string, unknown>).success
        : undefined;
    // Copilot reports a finished shell command as a successful result and
    // states the exit code only in its text. Claude Code records a non-zero
    // exit as a failure (`PostToolUseFailure`, `Exit code N`), except exit 1
    // from grep, diff, test and the like, so the same rule applies here.
    // Devin does the same, in the last line of the output. Qwen Code sends
    // `PostToolUseFailure` for a failed exit itself, and a post for exit 1
    // from grep, diff and test (checked by hand on 0.31.1), so the rule only
    // confirms its verdict.
    const textExitCode =
      copilotShellExitCode(toolName, toolResponse) ??
      devinShellExitCode(toolName, toolResponse) ??
      qwenShellExitCode(toolName, responseObj?.llmContent);
    // Kiro sends `success: false` for every non-zero exit, grep's exit 1
    // included, so a shell call with an exit code is judged by the same rule.
    const kiroExitCode = kiroShellExitCode(toolName, details);
    // A shell call's `tool_response.exitCode` (which the opencode and Kilo plugin
    // snippets send on an ordinary post) is judged the same way.
    const outputMeta = extractOutputMeta(toolName, toolResponse, data.tool_input);
    const shellExitCode =
      kiroExitCode ?? (typeof outputMeta?.exitCode === 'number' ? outputMeta.exitCode : undefined);
    event = {
      mode: 'post' as const,
      tool: toolName,
      timestamp,
      outputSize: sizeOf(toolResponse),
      success:
        textExitCode !== undefined &&
        isShellFailure(
          textExitCode,
          (data.tool_input as { command?: unknown } | undefined)?.command,
        )
          ? false
          : shellExitCode !== undefined
            ? !isShellFailure(
                shellExitCode,
                (data.tool_input as { command?: unknown } | undefined)?.command,
              )
            : typeof responseSuccess === 'boolean'
              ? responseSuccess
              : typeof detailsSuccess === 'boolean'
                ? detailsSuccess
                : true,
    };

    if (
      typeof data.duration_ms === 'number' &&
      Number.isFinite(data.duration_ms) &&
      data.duration_ms >= 0
    ) {
      event.nativeDurationMs = data.duration_ms;
    }

    // Store input metadata as fallback for orphaned-post pairing (pre-event may be missing)
    const postInputMeta = extractInputMeta(toolName, data.tool_input);
    if (postInputMeta !== undefined) event.toolInput = postInputMeta;

    // Store only the metadata fields needed for tool-specific parsing
    if (outputMeta !== undefined || textExitCode !== undefined || kiroExitCode !== undefined) {
      event.toolOutput = {
        ...outputMeta,
        ...(textExitCode !== undefined && { exitCode: textExitCode }),
        ...(kiroExitCode !== undefined && { exitCode: kiroExitCode }),
      };
    }

    if (recordContent && toolResponse !== undefined) {
      event.outputContent = recordedContent(toolResponse, maxContentLen);
    }
  } else if (eventName === 'posttoolusefailure') {
    event = {
      mode: 'post' as const,
      tool: toolName,
      timestamp,
      success: false,
      error: redact(data.error ?? 'unknown error'),
      isInterrupt: data.is_interrupt ?? false,
    };
    const failedExitCode = qwenShellExitCode(toolName, data.error);
    if (failedExitCode !== undefined) event.toolOutput = { exitCode: failedExitCode };

    if (
      typeof data.duration_ms === 'number' &&
      Number.isFinite(data.duration_ms) &&
      data.duration_ms >= 0
    ) {
      event.nativeDurationMs = data.duration_ms;
    }
  } else if (eventName === 'permissionrequest' || eventName === 'permissiondenied') {
    // A user rejection produces no hook event of its own — the processor
    // infers it from a permission-requested pre that never completes. A
    // request with no tool_use_id (Claude Code's) is written with its input
    // hash instead (see PermissionRequestHookEvent). A denial still needs the id.
    const hasId = typeof data.tool_use_id === 'string' && data.tool_use_id !== '';
    const canHash = eventName === 'permissionrequest' && data.tool_input !== undefined;
    if (!hasId && !canHash) {
      const missing =
        eventName === 'permissionrequest' ? 'tool_use_id or tool_input' : 'tool_use_id';
      process.stderr.write(`[preflight-collector] Dropping ${eventName} without ${missing}\n`);
      return;
    }
    event =
      eventName === 'permissionrequest'
        ? {
            mode: 'permission_request' as const,
            tool: toolName,
            timestamp,
            ...(!hasId && { inputHash: hashInput(data.tool_input) }),
          }
        : {
            mode: 'permission_denied' as const,
            tool: toolName,
            timestamp,
            ...(typeof data.denied_reason === 'string' &&
              data.denied_reason !== '' && { deniedReason: redact(data.denied_reason) }),
          };
  } else if (eventName === 'beforetool') {
    // Gemini CLI (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)
    // sends BeforeTool/AfterTool instead of PreToolUse/PostToolUse, but the
    // fields inside those events (tool_name, tool_input, tool_response) match
    // Claude Code's shape exactly — reuse the same field extraction as the
    // pretooluse branch above.
    event = {
      mode: 'pre' as const,
      tool: toolName,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input),
    };

    const inputMeta = extractInputMeta(toolName, data.tool_input);
    if (inputMeta !== undefined) event.toolInput = inputMeta;

    if (recordContent && data.tool_input !== undefined) {
      event.inputContent = recordedContent(data.tool_input, maxContentLen);
    }
  } else if (eventName === 'aftertool') {
    // Gemini CLI has no tool_response.success boolean (unlike Kiro/Amazon Q) —
    // failure is signaled by the presence of tool_response.error instead
    // (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md,
    // AfterTool's documented output fields: "tool_response... containing
    // llmContent, returnDisplay, and optional error").
    const toolResponse = data.tool_response;
    const hasError =
      toolResponse !== null &&
      typeof toolResponse === 'object' &&
      !Array.isArray(toolResponse) &&
      (toolResponse as Record<string, unknown>).error !== undefined;
    event = {
      mode: 'post' as const,
      tool: toolName,
      timestamp,
      outputSize: sizeOf(data.tool_response),
      success: !hasError,
    };

    const postInputMeta = extractInputMeta(toolName, data.tool_input);
    if (postInputMeta !== undefined) event.toolInput = postInputMeta;

    const outputMeta = extractOutputMeta(toolName, data.tool_response, data.tool_input);
    if (outputMeta !== undefined) event.toolOutput = outputMeta;

    if (recordContent && data.tool_response !== undefined) {
      event.outputContent = recordedContent(data.tool_response, maxContentLen);
    }
  } else if (eventName === 'beforeshellexecution') {
    // Cursor's shell hooks carry no tool_name field — the event name itself
    // identifies the tool. Confirmed payload shape:
    // https://blog.gitbutler.com/cursor-hooks-deep-dive
    const command = data.command ?? '';
    event = {
      mode: 'pre' as const,
      tool: 'Bash',
      timestamp,
      inputSize: sizeOf(command),
      inputHash: hashInput(command),
      toolInput: bashCommandInput(command),
    };
  } else if (eventName === 'aftershellexecution') {
    // Cursor doesn't document a distinct failure event for shell (unlike
    // Claude Code's PostToolUseFailure) and no source confirms afterShellExecution's
    // exact payload fields — treat as success absent any failure signal, same
    // convention as Claude Code's PostToolUse-without-PostToolUseFailure.
    event = {
      mode: 'post' as const,
      tool: 'Bash',
      timestamp,
      success: true,
      outputSize: sizeOf(data.output),
    };
  } else if (eventName === 'beforemcpexecution') {
    // tool_name here is an arbitrary third-party MCP tool name, not one of
    // Preflight's canonical built-in tool names — passed through as-is
    // (identity), matching how src/platforms/generic-mcp-adapter.ts already
    // treats third-party MCP tool names.
    const mcpTool = data.tool_name ?? 'unknown';
    event = {
      mode: 'pre' as const,
      tool: mcpTool,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input),
    };
  } else if (eventName === 'aftermcpexecution') {
    // result_json is the "JSON string of the tool response"
    // (https://cursor.com/docs/agent/hooks), an MCP tool result that carries isError.
    const mcpTool = data.tool_name ?? 'unknown';
    event = {
      mode: 'post' as const,
      tool: mcpTool,
      timestamp,
      success: !isMcpErrorResult(data.result_json),
      outputSize: sizeOf(data.result_json),
    };
    // afterMCPExecution names the server from mcp.json (https://cursor.com/docs/agent/hooks).
    selfReportCall = {
      tool: mcpTool,
      server: data.mcp_server_name,
      args: data.tool_input,
      result: data.result_json,
    };
  } else if (eventName === 'beforereadfile') {
    // Cursor has no "afterReadFile" event — beforeReadFile is the only file-read
    // hook that exists (confirmed: https://blog.gitbutler.com/cursor-hooks-deep-dive
    // documents 6 original hooks, none pair with beforeReadFile). Emitted directly
    // as a completed post event — the same code path event-processor.ts already
    // uses for an orphaned PostToolUse with no matching pre-event — rather than
    // inventing new pairing semantics for a "pre-only" tool call.
    event = {
      mode: 'post' as const,
      tool: 'Read',
      timestamp,
      success: true,
      inputSize: sizeOf(data.file_path),
      outputSize: sizeOf(data.content),
      ...(data.file_path !== undefined && { toolInput: { file_path: data.file_path } }),
    };
    // data.content carries the actual file contents — never write it to the
    // buffer unless recordContent is enabled, same as Claude Code's existing
    // tool_response/tool_input content handling.
    if (recordContent && data.content !== undefined) {
      event.outputContent = recordedContent(data.content, maxContentLen);
    }
  } else if (eventName === 'afterfileedit') {
    // Cursor has no "beforeFileEdit" event — afterFileEdit is post-only,
    // mirror image of beforeReadFile above: emitted directly as a completed
    // post event via the same orphaned-post code path.
    event = {
      mode: 'post' as const,
      tool: 'Edit',
      timestamp,
      success: true,
      inputSize: sizeOf(data.edits),
      ...(data.file_path !== undefined && { toolInput: { file_path: data.file_path } }),
    };
  } else if (isAntigravityPre) {
    // Antigravity PreToolUse — see isAntigravityPre above for how it is told
    // apart from PostToolUse.
    const agyToolName = data.toolCall?.name ?? 'unknown';
    event = {
      mode: 'pre' as const,
      tool: agyToolName,
      timestamp,
      inputSize: sizeOf(data.toolCall?.args),
      inputHash: hashInput(data.toolCall?.args),
      ...agyToolUseId,
    };

    // Raw Antigravity argument names (CommandLine, TargetFile, etc.) don't
    // match any canonical-name case in extractInputMeta()'s switch, so this
    // currently always returns undefined — a known, documented gap (see
    // docs/ADAPTERS.md's Antigravity section), not a guess at field names.
    const inputMeta = extractInputMeta(agyToolName, data.toolCall?.args);
    if (inputMeta !== undefined) event.toolInput = inputMeta;

    if (recordContent && data.toolCall?.args !== undefined) {
      event.inputContent = recordedContent(data.toolCall.args, maxContentLen);
    }
  } else if (isAntigravityPost) {
    // Antigravity PostToolUse — carries the same `toolCall` as PreToolUse
    // plus an optional `error`. A paired call takes its toolName from the
    // pre-event (HookEventProcessor.handlePostEvent()), but this post's own
    // tool name still matters: it is the FIFO pairing key when there is no
    // stepIdx, and the record's toolName when the post is orphaned.
    const hasError = typeof data.error === 'string' && data.error !== '';
    event = {
      mode: 'post' as const,
      tool: data.toolCall?.name ?? 'unknown',
      timestamp,
      success: !hasError,
      ...agyToolUseId,
      ...(typeof data.error === 'string' && data.error !== '' && { error: redact(data.error) }),
    };
  } else if (eventName === 'stopfailure') {
    // Fires once per turn when a model-API call ultimately fails after
    // Claude Code's own internal retries are exhausted
    // (code.claude.com/docs/en/hooks.md). Pure notification — no decision
    // control. `data.error` here is the 10-value closed error-type enum
    // (rate_limit | overloaded | authentication_failed | ... | unknown),
    // mapped downstream to ApiErrorType by
    // metrics/api-failure-tracker.ts#mapClaudeCodeErrorType — never mapped
    // here, since storage/types.ts must not depend on that module.
    event = {
      mode: 'api_failure' as const,
      errorType: data.error ?? 'unknown',
      timestamp,
    };

    // error_details/last_assistant_message are free-text "content" — same
    // sensitivity class as tool input/output content — unlike errorType
    // (a safe closed enum), so both are gated behind recordContent.
    if (recordContent) {
      if (data.error_details !== undefined) {
        event.errorDetails = recordedContent(data.error_details, maxContentLen);
      }
      if (typeof data.last_assistant_message === 'string') {
        event.lastAssistantMessage = recordedContent(data.last_assistant_message, maxContentLen);
      }
    }
  } else if (eventName === 'sessionstart') {
    // Fires on every session — startup/resume/clear/compact/fork, per
    // data.source (code.claude.com/docs/en/hooks.md). Pure notification —
    // no decision control used here. The four resume-cost fields are only
    // ever present for source 'resume'/'fork'; SessionResumeTracker (the
    // consumer) treats their absence as "nothing to report", not an error.
    event = {
      mode: 'session_start' as const,
      timestamp,
      ...(typeof data.source === 'string' && { source: data.source }),
      ...(typeof data.seconds_since_last_response === 'number' && {
        secondsSinceLastResponse: data.seconds_since_last_response,
      }),
      ...(typeof data.context_tokens === 'number' && { contextTokens: data.context_tokens }),
      ...(typeof data.prompt_cache_likely_expired === 'boolean' && {
        promptCacheLikelyExpired: data.prompt_cache_likely_expired,
      }),
      ...(typeof data.estimated_cache_write_usd === 'number' && {
        estimatedCacheWriteUsd: data.estimated_cache_write_usd,
      }),
    };
  } else if (eventName === 'instructionsloaded') {
    // Fires each time a CLAUDE.md or .claude/rules/*.md file is loaded into
    // context (code.claude.com/docs/en/hooks.md), including at session start
    // — a moment no tool-call heuristic can see. Pure notification — no
    // decision control. file_path is a path, not file content, so it's
    // unconditional like transcript_path/cwd above, not gated on recordContent.
    event = {
      mode: 'instructions_loaded' as const,
      filePath: data.file_path ?? 'unknown',
      timestamp,
      ...(typeof data.memory_type === 'string' && { memoryType: data.memory_type }),
      ...(typeof data.load_reason === 'string' && { loadReason: data.load_reason }),
    };
  } else if (eventName === 'postmodelswitch') {
    // Fires after the session's model changes (code.claude.com/docs/en/hooks.md).
    // Pure notification — no decision control (PreModelSwitch has that; not
    // installed here). Model IDs are a closed-ish identifier vocabulary
    // (e.g. 'claude-opus-5'), not free-text content, so unlike
    // error_details/last_assistant_message above these aren't gated behind
    // recordContent.
    event = {
      mode: 'model_switch' as const,
      fromModel: data.from_model ?? 'unknown',
      toModel: data.to_model ?? 'unknown',
      timestamp,
      ...(data.requested_model !== undefined && { requestedModel: data.requested_model }),
      ...(typeof data.source === 'string' && { source: data.source }),
    };
  } else if (eventName === 'userpromptsubmit') {
    // Fires when the user submits a prompt, before Claude processes it
    // (code.claude.com/docs/en/hooks.md). Pure notification — no decision
    // control used here (this hook CAN block/modify the prompt via a JSON
    // decision, but this collector never emits one). Only the leading slash
    // token is captured because it is a skill identifier, the same class as
    // tool_input.skill already captured by parseSkill() — no other prompt
    // content is read. Not gated behind recordContent, matching skillName on
    // Skill tool calls.
    // The lookahead rejects a pasted absolute path (`/Users/me/app.ts`), which
    // would otherwise open a skill run named `Users`.
    const slashCommand =
      typeof data.prompt === 'string'
        ? /^\/([A-Za-z0-9_:.\-]+)(?=\s|$)/.exec(data.prompt)?.[1]
        : undefined;
    event = {
      mode: 'user_prompt_submit' as const,
      timestamp,
      ...(slashCommand !== undefined && { slashCommand }),
    };
  } else if (eventName === 'stop') {
    // Fires when the main agent has finished responding
    // (code.claude.com/docs/en/hooks.md) — NOT on a user interrupt, so this
    // is a corroborating precise signal for TurnTracker/TaskDetector, not a
    // full replacement for their idle-gap heuristics. Pure notification —
    // no decision control used here (Stop CAN block Claude from stopping
    // via a JSON decision, but this collector never emits one).
    // Deliberately no content captured — last_assistant_message/
    // background_tasks/session_crons are all real fields on this hook's
    // input, but none are needed just to mark "a turn/task ended here".
    event = {
      mode: 'stop' as const,
      timestamp,
    };
  } else {
    // Unknown hook event — ignore silently
    return;
  }

  // Attach session metadata
  if (data.cwd) event.cwd = data.cwd;
  if (data.transcript_path) event.transcriptPath = data.transcript_path;
  if (data.permission_mode) event.permissionMode = data.permission_mode;
  if (sessionId) event.sessionId = sessionId;
  // Stamp the true originating platform at write time, using this hook
  // invocation's own environment — this is the only point in the pipeline
  // that reliably reflects the real host, since whichever process later
  // drains the buffer (e.g. --local's unscoped drain of an unowned session,
  // see LocalSessionAggregator) may have detected a completely different
  // platform for itself. Deliberately reads env vars directly (and imports
  // only the light claude-code-adapter const, not the full registry) instead
  // of going through PlatformRegistry — registry-based detection adds
  // measurable overhead on this hot, pre+post-per-tool-call path.
  const stampedPlatform = HOOK_EVENT_PLATFORM[eventName ?? ''] ?? detectStampPlatform(sessionId);
  if (stampedPlatform) event.platform = stampedPlatform;
  const selfReport =
    selfReportCall &&
    stampedPlatform &&
    hookSelfReportLine(selfReportCall, sessionId, timestamp, stampedPlatform);
  // The report line lands after this call's event, so an engine that owns the
  // conversation would still estimate the call's output from its size on top
  // of the report.
  if (selfReport) delete event.outputSize;
  if (data.tool_use_id) event.toolUseId = data.tool_use_id;
  if (data.agent_id) event.agentId = data.agent_id;
  if (data.agent_type) event.agentType = data.agent_type;

  const newReport = selfReport && claimReport(getStorageDir(), selfReport) ? selfReport : undefined;
  // Write to buffer — wrapped in try/catch for resilience.
  let reportAttempted = false;
  try {
    const bufferPath = getBufferPath(sessionId);
    const bufferDir = dirname(bufferPath);
    if (!existsSync(bufferDir)) {
      mkdirSync(bufferDir, { recursive: true, mode: 0o700 });
    }

    if (
      event.toolUseId === undefined &&
      (event.mode === 'pre' || event.mode === 'post') &&
      !POST_ONLY_EVENTS.has(eventName ?? '')
    ) {
      const id =
        event.mode === 'pre'
          ? mintToolUseId(bufferPath, String(event.tool), timestamp)
          : takeMintedToolUseId(bufferPath, String(event.tool), timestamp, {
              failure: eventName === 'posttoolusefailure',
              input: data.tool_input,
            });
      if (id !== undefined) event.toolUseId = id;
    }

    const line = JSON.stringify(event) + '\n';

    appendToHookBuffer(bufferPath, line);
    if (newReport) {
      reportAttempted = true;
      appendToHookBuffer(bufferPath, JSON.stringify(newReport) + '\n');
    }
  } catch (err) {
    // A report line a drain can read keeps its claim. Any other failure frees it for a retry.
    if (newReport && !(reportAttempted && err instanceof LineWrittenError)) {
      releaseReport(getStorageDir(), newReport);
    }
    // A closed stderr (EPIPE) must not turn a dropped event into a failed hook.
    if (!stderrSinkInstalled) {
      stderrSinkInstalled = true;
      process.stderr.on('error', () => undefined);
    }
    try {
      process.stderr.write(`[preflight-collector] Dropping a hook event: ${String(err)}\n`);
    } catch {
      // The hook still exits 0.
    }
  }

  // Gemini CLI's own hook examples always print "{}" before exiting 0, even
  // for pure side-effect hooks — see the isGeminiCli comment above. Gated to
  // Gemini CLI only; no other platform's collector behavior changes.
  if (isGeminiCli) {
    try {
      process.stdout.write('{}\n');
    } catch {
      // Silent failure — never block Gemini CLI
    }
  }

  // Antigravity requires a stdout reply on every PreToolUse/PostToolUse hook
  // invocation (https://antigravity.google/docs/hooks#inputoutput-contract) —
  // a required `decision` field for PreToolUse, an empty object for
  // PostToolUse. PostToolUse's schema has no `decision` field, so sending one
  // fails protojson unmarshaling and the host's tool call with it (#793).
  // Preflight is observation-only, so PreToolUse always allows.
  if (isAntigravityPre) {
    try {
      process.stdout.write('{"decision":"allow"}\n');
    } catch {
      // Silent failure — never block Antigravity
    }
  } else if (isAntigravityPost) {
    try {
      process.stdout.write('{}\n');
    } catch {
      // Silent failure — never block Antigravity
    }
  }
}

// Exported for testing
export {
  processHook,
  redact,
  hashInput,
  sizeOf,
  truncate,
  getRecordContent,
  getBufferPath,
  writePpidBreadcrumb,
  writeCwdBreadcrumb,
  readStdinSync,
};

// ---------------------------------------------------------------------------
// Entry point — only when run directly (not when imported by the MCP server)
// ---------------------------------------------------------------------------

import { realpathSync } from 'node:fs';

const _resolvedScript = (() => {
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return process.argv[1];
  }
})();
const _isDirectExecution =
  _resolvedScript != null && /collector-script\.[jt]s$/.test(_resolvedScript);

/**
 * Seam for unit tests: replace the underlying synchronous read so tests can
 * exercise both platform branches without reading the real fd 0, which can
 * hang inside a test runner. Production code never sets this.
 * @internal
 */
export const _stdinFs = {
  readFileSync: (pathOrFd: string | number): string => readFileSync(pathOrFd, 'utf-8'),
};

/**
 * Windows has no `/dev/stdin` device file, so reading stdin synchronously
 * there requires going through its file descriptor (0) directly instead.
 * POSIX keeps using the `/dev/stdin` path rather than switching to the fd
 * everywhere, since reading a pipe fd directly can throw EAGAIN there.
 *
 * The win32 branch relies on a libuv fix (v1.44, Feb 2022) that stopped
 * treating a closed pipe as an EOF *error* on Windows — before that, reading
 * fd 0 while stdin was piped (exactly how Claude Code invokes this script)
 * threw instead of returning cleanly. package.json's `engines.node` floor
 * (>=22) is well past every Node release carrying that fix; don't lower it
 * without re-checking this. See nodejs/node#35997 and libuv/libuv#3043.
 *
 * `/dev/stdin` is a symlink to `/proc/self/fd/0`, so opening it is a fresh
 * `open()` subject to a permission check against the pipe's current owner —
 * unlike reading the already-inherited fd 0, which needs no such check. That
 * distinction is invisible on a normal POSIX host, but surfaces when Claude
 * Code runs on a Windows host and spawns this script inside WSL via
 * `wsl.exe`: the piped stdin crossing that boundary is created by WSL's
 * root-owned init/relay (root:root, mode 0600), so re-opening `/dev/stdin`
 * fails with EACCES for the non-root user even though fd 0 is readable.
 *
 * A second case where the path fails but the fd works: when the spawning
 * process is itself Node/Electron (VS Code's Copilot Chat runs hooks this
 * way), libuv backs a `stdio: 'pipe'` child with a *socketpair* rather than
 * a FIFO. `open()` on a unix socket via /proc/self/fd fails with ENXIO, so
 * `/dev/stdin` is unusable there even though fd 0 reads fine.
 *
 * Rather than enumerate errnos, fall back to the fd on any /dev/stdin
 * failure — the fd read is the more universally correct source, and the path
 * is only preferred to dodge the EAGAIN risk noted above. If the fallback
 * fails too, that error propagates.
 */
function readStdinSync(): string {
  if (process.platform === 'win32') {
    return _stdinFs.readFileSync(process.stdin.fd);
  }
  try {
    return _stdinFs.readFileSync('/dev/stdin');
  } catch {
    return _stdinFs.readFileSync(process.stdin.fd);
  }
}

if (_isDirectExecution) {
  try {
    const stdin = readStdinSync();
    if (stdin.trim()) {
      processHook(stdin, process.argv[2]);
    }
  } catch {
    // Silent failure — never block Claude Code
  }
}
