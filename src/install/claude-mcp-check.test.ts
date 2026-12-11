import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import {
  checkMcpRegistration,
  type JsonFileRead,
  type McpRegistrationDeps,
} from './claude-mcp-check.js';

const CLAUDE_JSON = '/home/u/.claude.json';
const MCP_JSON = '/home/u/.mcp.json';

function makeDeps(
  files: Record<string, JsonFileRead>,
  cliPath: string | null,
): McpRegistrationDeps {
  return {
    claudeJsonPath: CLAUDE_JSON,
    mcpConfigPath: MCP_JSON,
    readJson: (path) => files[path] ?? { kind: 'missing' },
    findCli: () => cliPath,
  };
}

const registered: JsonFileRead = {
  kind: 'ok',
  value: {
    mcpServers: {
      'newrelic-preflight': { command: '/usr/local/bin/preflight', args: ['--stdio'] },
    },
  },
};

describe('checkMcpRegistration', () => {
  it('passes when .claude.json has the user-scope entry, without looking for the CLI', () => {
    let cliLooked = false;
    const deps = {
      ...makeDeps({ [CLAUDE_JSON]: registered }, null),
      findCli: () => {
        cliLooked = true;
        return null;
      },
    };
    const result = checkMcpRegistration(undefined, deps);
    expect(result.status).toBe('ok');
    expect(result.fix).toBeUndefined();
    expect(cliLooked).toBe(false);
  });

  it('warns with the fix from the ~/.mcp.json entry when the CLI is present and nothing is registered', () => {
    const mcp: JsonFileRead = {
      kind: 'ok',
      value: {
        mcpServers: {
          'newrelic-preflight': { command: '/opt/pf/bin/preflight', args: ['--stdio'] },
        },
      },
    };
    const result = checkMcpRegistration(
      'claude-code',
      makeDeps({ [CLAUDE_JSON]: { kind: 'ok', value: {} }, [MCP_JSON]: mcp }, '/usr/bin/claude'),
    );
    expect(result.status).toBe('warn');
    expect(result.fix).toBe(
      'claude mcp add --scope user newrelic-preflight -- /opt/pf/bin/preflight --stdio',
    );
  });

  it('warns when .claude.json is absent but the CLI is present, using the bare binary without a readable ~/.mcp.json', () => {
    const result = checkMcpRegistration(undefined, makeDeps({}, '/usr/bin/claude'));
    expect(result.status).toBe('warn');
    expect(result.fix).toBe('claude mcp add --scope user newrelic-preflight -- preflight --stdio');
  });

  it('warns when other servers are registered but not Preflight', () => {
    const other: JsonFileRead = { kind: 'ok', value: { mcpServers: { other: { command: 'x' } } } };
    const result = checkMcpRegistration(
      undefined,
      makeDeps({ [CLAUDE_JSON]: other }, '/usr/bin/claude'),
    );
    expect(result.status).toBe('warn');
  });

  it('skips with "could not tell" when the file exists but the CLI is missing', () => {
    const result = checkMcpRegistration(
      undefined,
      makeDeps({ [CLAUDE_JSON]: { kind: 'ok', value: {} } }, null),
    );
    expect(result.status).toBe('skip');
    expect(result.detail).toMatch(/could not tell/i);
    expect(result.fix).toBeUndefined();
  });

  it('skips quietly when neither the CLI nor .claude.json exists', () => {
    const result = checkMcpRegistration(undefined, makeDeps({}, null));
    expect(result.status).toBe('skip');
    expect(result.detail).toMatch(/does not appear to be installed/);
  });

  it('skips with "could not tell" when .claude.json is not valid JSON, even with the CLI present', () => {
    const result = checkMcpRegistration(
      undefined,
      makeDeps({ [CLAUDE_JSON]: { kind: 'unreadable' } }, '/usr/bin/claude'),
    );
    expect(result.status).toBe('skip');
    expect(result.detail).toMatch(/could not tell/i);
  });

  it('skips for another platform', () => {
    const result = checkMcpRegistration('cursor', makeDeps({}, '/usr/bin/claude'));
    expect(result.status).toBe('skip');
  });
});

describe('checkMcpRegistration default file reading', () => {
  let dir: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-check-'));
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads .claude.json under CLAUDE_CONFIG_DIR', () => {
    const configDir = join(dir, 'cfg');
    mkdirSync(configDir);
    writeFileSync(
      join(configDir, '.claude.json'),
      JSON.stringify({ mcpServers: { 'newrelic-preflight': { command: 'p', args: ['--stdio'] } } }),
    );
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const result = checkMcpRegistration('claude-code');
    expect(result.status).toBe('ok');
    expect(result.detail).toContain(join(configDir, '.claude.json'));
  });

  it('treats a malformed .claude.json under CLAUDE_CONFIG_DIR as could-not-tell', () => {
    writeFileSync(join(dir, '.claude.json'), '{ not json');
    process.env.CLAUDE_CONFIG_DIR = dir;
    const result = checkMcpRegistration('claude-code');
    expect(result.status).toBe('skip');
    expect(result.detail).toMatch(/could not tell/i);
  });
});
