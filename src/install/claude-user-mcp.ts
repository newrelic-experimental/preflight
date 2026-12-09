import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { MCP_SERVER_KEY } from './install-helper.js';
import { resolveNamedBinaryOnPath } from './schedule.js';

// Claude Code treats ~/.mcp.json as a project file: it does not start a server listed
// there until the user approves it in an interactive prompt, and a user who declined it
// sees it as Rejected. The hooks still write events to the local buffer, but nothing
// sends them, with no error anywhere. A server added at user scope starts in every
// folder with no prompt, and still starts when the ~/.mcp.json entry was rejected.

const CLI_TIMEOUT_MS = 30_000;

export interface McpServerSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export type ClaudeUserMcpResult =
  | { readonly status: 'registered'; readonly cliPath: string }
  | { readonly status: 'cli-not-found' }
  | { readonly status: 'failed'; readonly cliPath: string; readonly reason: string };

export interface ClaudeCliDeps {
  readonly home: string;
  readonly findOnPath: (name: string) => string | null;
  readonly isExecutable: (path: string) => boolean;
  readonly run: (cliPath: string, args: readonly string[]) => void;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultDeps(): ClaudeCliDeps {
  return {
    home: homedir(),
    findOnPath: resolveNamedBinaryOnPath,
    isExecutable: isExecutableFile,
    run: (cliPath, args) => {
      execFileSync(cliPath, [...args], { stdio: 'pipe', timeout: CLI_TIMEOUT_MS });
    },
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

/** Reads the Preflight server's command and args out of a merged ~/.mcp.json object. */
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

/** The command a user can run by hand when the install could not. */
export function manualRegisterCommand(spec: McpServerSpec): string {
  return `claude mcp add --scope user ${MCP_SERVER_KEY} -- ${[spec.command, ...spec.args].join(' ')}`;
}

/**
 * Registers the server at user scope. Removes any user-scope entry of the same name first,
 * so a re-run is idempotent and a moved binary path is refreshed. The CLI is handed an argv
 * array and no shell.
 */
export function registerClaudeUserMcp(
  spec: McpServerSpec,
  deps: ClaudeCliDeps = defaultDeps(),
): ClaudeUserMcpResult {
  const cliPath = findClaudeCli(deps);
  if (cliPath === null) return { status: 'cli-not-found' };
  try {
    deps.run(cliPath, ['mcp', 'remove', '--scope', 'user', MCP_SERVER_KEY]);
  } catch {
    // Not registered yet: nothing to remove.
  }
  try {
    deps.run(cliPath, [
      'mcp',
      'add',
      '--scope',
      'user',
      MCP_SERVER_KEY,
      '--',
      spec.command,
      ...spec.args,
    ]);
  } catch (err) {
    return { status: 'failed', cliPath, reason: err instanceof Error ? err.message : String(err) };
  }
  return { status: 'registered', cliPath };
}

/** Removes the user-scope entry. Returns true only when the CLI reported it removed. */
export function removeClaudeUserMcp(deps: ClaudeCliDeps = defaultDeps()): boolean {
  const cliPath = findClaudeCli(deps);
  if (cliPath === null) return false;
  try {
    deps.run(cliPath, ['mcp', 'remove', '--scope', 'user', MCP_SERVER_KEY]);
    return true;
  } catch {
    return false;
  }
}
