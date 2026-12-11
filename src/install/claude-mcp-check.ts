import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  findClaudeCli,
  manualRegisterCommand,
  serverSpecFromMcpConfig,
  type McpServerSpec,
} from './claude-user-mcp.js';
import { detectMcpConfigPath, MCP_SERVER_KEY } from './install-helper.js';
import type { DiagnosticCheck } from './diagnostics.js';

const CHECK_NAME = 'MCP server registration';

// What the check learned from reading one JSON file: absent, unreadable or not JSON, or parsed.
export type JsonFileRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'ok'; readonly value: Record<string, unknown> };

export interface McpRegistrationDeps {
  readonly claudeJsonPath: string;
  readonly mcpConfigPath: string;
  readonly readJson: (path: string) => JsonFileRead;
  readonly findCli: () => string | null;
}

function readJsonFile(path: string): JsonFileRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { kind: 'unreadable' };
    }
    return { kind: 'ok', value: parsed as Record<string, unknown> };
  } catch {
    return { kind: 'unreadable' };
  }
}

// Claude Code keeps its user-scope servers in `.claude.json`: under CLAUDE_CONFIG_DIR when
// that is set, else in the home directory.
function claudeJsonLocation(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  return configDir ? join(configDir, '.claude.json') : join(homedir(), '.claude.json');
}

function defaultDeps(): McpRegistrationDeps {
  return {
    claudeJsonPath: claudeJsonLocation(),
    mcpConfigPath: detectMcpConfigPath('user'),
    readJson: readJsonFile,
    findCli: () => findClaudeCli(),
  };
}

function hasUserScopeEntry(claudeJson: Record<string, unknown>): boolean {
  const servers = claudeJson.mcpServers;
  if (typeof servers !== 'object' || servers === null) return false;
  const entry = (servers as Record<string, unknown>)[MCP_SERVER_KEY];
  return typeof entry === 'object' && entry !== null;
}

// The command to paste: the entry `preflight install` wrote to ~/.mcp.json when it can be read
// (so the path matches this install), else the bare binary name.
function fixSpec(deps: McpRegistrationDeps): McpServerSpec {
  const mcpConfig = deps.readJson(deps.mcpConfigPath);
  const spec = mcpConfig.kind === 'ok' ? serverSpecFromMcpConfig(mcpConfig.value) : null;
  return spec ?? { command: 'preflight', args: ['--stdio'] };
}

/**
 * Reports whether Claude Code starts the Preflight MCP server. A server that only lives in
 * ~/.mcp.json is not started until the user approves a prompt, so a user who never saw it
 * has hooks writing events that nothing sends. The check reads `.claude.json` for the
 * user-scope entry, which starts everywhere with no prompt. It does not spawn the server and
 * cannot see a project-scope Pending or Rejected entry, which no longer matters once a
 * user-scope entry exists. Where it cannot tell, it skips instead of failing.
 */
export function checkMcpRegistration(
  platform: string | undefined,
  deps: McpRegistrationDeps = defaultDeps(),
): DiagnosticCheck {
  if (platform !== undefined && platform !== 'claude-code') {
    return {
      check: CHECK_NAME,
      status: 'skip',
      detail: `This check only reads Claude Code's server list, not applicable to "${platform}".`,
    };
  }

  const claudeJson = deps.readJson(deps.claudeJsonPath);
  if (claudeJson.kind === 'ok' && hasUserScopeEntry(claudeJson.value)) {
    return {
      check: CHECK_NAME,
      status: 'ok',
      detail: `Registered at user scope in ${deps.claudeJsonPath}`,
    };
  }

  const cliPath = deps.findCli();
  if (claudeJson.kind === 'unreadable') {
    return {
      check: CHECK_NAME,
      status: 'skip',
      detail: `Could not tell: ${deps.claudeJsonPath} could not be read as JSON.`,
    };
  }
  if (cliPath === null) {
    return {
      check: CHECK_NAME,
      status: 'skip',
      detail:
        claudeJson.kind === 'missing'
          ? 'Claude Code does not appear to be installed (no `claude` CLI and no .claude.json).'
          : 'Could not tell: the `claude` CLI was not found, so the server cannot be registered from here.',
    };
  }
  return {
    check: CHECK_NAME,
    status: 'warn',
    detail:
      'No user-scope entry. Claude Code does not start a server that only lives in ~/.mcp.json until you approve it in its prompt, so Preflight may be capturing events that nothing sends.',
    fix: manualRegisterCommand(fixSpec(deps)),
  };
}
