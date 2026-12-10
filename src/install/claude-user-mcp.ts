import { homedir } from 'node:os';
import { join } from 'node:path';

import { execCliBinary } from './exec-cli.js';
import { MCP_SERVER_KEY } from './install-helper.js';
import { isExecutableFile, resolveNamedBinaryOnPath } from './schedule.js';

// Claude Code treats ~/.mcp.json as a project file: it does not start a server listed
// there until the user approves it in an interactive prompt, and a user who declined it
// sees it as Rejected. The hooks still write events to the local buffer, but nothing
// sends them, with no error anywhere. A server added at user scope starts in every
// folder with no prompt, and still starts when the ~/.mcp.json entry was rejected.

const CLI_TIMEOUT_MS = 30_000;
const REMOVE_ARGS = ['mcp', 'remove', '--scope', 'user', MCP_SERVER_KEY] as const;
// What `claude mcp add` prints on stderr, and exits 1, when the name is already registered.
const ALREADY_REGISTERED = /already exists/i;

export interface McpServerSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export type ClaudeUserMcpResult =
  | { readonly status: 'registered'; readonly cliPath: string }
  | { readonly status: 'cli-not-found' }
  | {
      readonly status: 'failed';
      readonly cliPath: string;
      readonly reason: string;
      // True when replacing an existing entry failed after the old one was removed.
      readonly removedExisting: boolean;
    };

export interface ClaudeCliDeps {
  readonly home: string;
  readonly findOnPath: (name: string) => string | null;
  readonly isExecutable: (path: string) => boolean;
  readonly run: (cliPath: string, args: readonly string[]) => void;
}

function defaultDeps(): ClaudeCliDeps {
  return {
    home: homedir(),
    findOnPath: resolveNamedBinaryOnPath,
    isExecutable: isExecutableFile,
    run: (cliPath, args) => execCliBinary(cliPath, args, { timeoutMs: CLI_TIMEOUT_MS }),
  };
}

/**
 * Finds the Claude Code CLI. A root-run install that re-runs itself as another user keeps
 * root's PATH but gets that user's HOME, and the native installer puts `claude` under the
 * user's home, so the usual install locations are checked after PATH.
 */
export function findClaudeCli(deps: ClaudeCliDeps = defaultDeps()): string | null {
  const onPath = deps.findOnPath('claude');
  if (onPath !== null) return onPath;
  const fileName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = [
    join(deps.home, '.local', 'bin'),
    join(deps.home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(deps.home, '.npm-global', 'bin'),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, fileName);
    if (deps.isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Reads the Preflight server's command and args out of a merged ~/.mcp.json object. Other
 * fields on the entry, such as a user-added `env`, are not copied: the CLI would take their
 * values as arguments, where `ps` shows them.
 */
export function serverSpecFromMcpConfig(config: Record<string, unknown>): McpServerSpec | null {
  const servers = config.mcpServers;
  if (typeof servers !== 'object' || servers === null) return null;
  const entry = (servers as Record<string, unknown>)[MCP_SERVER_KEY];
  if (typeof entry !== 'object' || entry === null) return null;
  const { command, args } = entry as { command?: unknown; args?: unknown };
  if (typeof command !== 'string' || command === '') return null;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) {
    return null;
  }
  return { command, args };
}

// Quotes one word for a shell, so a path with a space still pastes as one argument.
function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(word)) return word;
  if (process.platform === 'win32') return `"${word}"`;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The command a user can run by hand when the install could not. */
export function manualRegisterCommand(spec: McpServerSpec): string {
  const words = [spec.command, ...spec.args].map(shellQuote).join(' ');
  return `claude mcp add --scope user ${MCP_SERVER_KEY} -- ${words}`;
}

function addArgs(spec: McpServerSpec): readonly string[] {
  return ['mcp', 'add', '--scope', 'user', MCP_SERVER_KEY, '--', spec.command, ...spec.args];
}

// execFileSync puts the child's stderr in the error message and on `stderr`.
function failureText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const stderr = (err as { stderr?: unknown }).stderr;
  return `${err.message}\n${typeof stderr === 'string' || Buffer.isBuffer(stderr) ? stderr.toString() : ''}`;
}

function failureReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Registers the server at user scope. A fresh registration is one CLI call. When the CLI
 * says the name is already registered, the old entry is replaced so a re-run is idempotent
 * and a moved binary path is refreshed. If the first add fails for any other reason, an
 * existing entry is left alone. Replacing is not atomic: when the add after the remove
 * fails, the old entry is gone, and the result says so through `removedExisting`. The CLI
 * is handed an argv array and no shell.
 */
export function registerClaudeUserMcp(
  spec: McpServerSpec,
  deps: ClaudeCliDeps = defaultDeps(),
): ClaudeUserMcpResult {
  const cliPath = findClaudeCli(deps);
  if (cliPath === null) return { status: 'cli-not-found' };
  try {
    deps.run(cliPath, addArgs(spec));
    return { status: 'registered', cliPath };
  } catch (err) {
    if (!ALREADY_REGISTERED.test(failureText(err))) {
      return { status: 'failed', cliPath, reason: failureReason(err), removedExisting: false };
    }
  }
  let removedExisting = false;
  try {
    deps.run(cliPath, REMOVE_ARGS);
    removedExisting = true;
    deps.run(cliPath, addArgs(spec));
    return { status: 'registered', cliPath };
  } catch (err) {
    return { status: 'failed', cliPath, reason: failureReason(err), removedExisting };
  }
}

export type ClaudeUserMcpRemoval = 'removed' | 'not-registered' | 'cli-not-found';

/** Removes the user-scope entry. `not-registered` covers both "no such entry" and a CLI error. */
export function removeClaudeUserMcp(deps: ClaudeCliDeps = defaultDeps()): ClaudeUserMcpRemoval {
  const cliPath = findClaudeCli(deps);
  if (cliPath === null) return 'cli-not-found';
  try {
    deps.run(cliPath, REMOVE_ARGS);
    return 'removed';
  } catch {
    return 'not-registered';
  }
}

/** The command a user can run by hand to remove the entry the install added. */
export const MANUAL_REMOVE_COMMAND = `claude mcp remove --scope user ${MCP_SERVER_KEY}`;
