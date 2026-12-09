import { describe, it, expect, jest } from '@jest/globals';

import {
  findClaudeCli,
  manualRegisterCommand,
  registerClaudeUserMcp,
  removeClaudeUserMcp,
  serverSpecFromMcpConfig,
  type ClaudeCliDeps,
} from './claude-user-mcp.js';

const SPEC = { command: '/usr/local/bin/preflight', args: ['--stdio'] } as const;

function makeDeps(overrides: Partial<ClaudeCliDeps> = {}): ClaudeCliDeps {
  return {
    home: '/home/dev',
    findOnPath: () => null,
    isExecutable: () => false,
    run: () => undefined,
    ...overrides,
  };
}

describe('findClaudeCli', () => {
  it('prefers a claude found on PATH', () => {
    const deps = makeDeps({
      findOnPath: () => '/opt/bin/claude',
      isExecutable: () => true,
    });
    expect(findClaudeCli(deps)).toBe('/opt/bin/claude');
  });

  it("finds the native installer's copy under the user's home when PATH has none", () => {
    const deps = makeDeps({
      isExecutable: (path) => path === '/home/dev/.local/bin/claude',
    });
    expect(findClaudeCli(deps)).toBe('/home/dev/.local/bin/claude');
  });

  it('finds a Homebrew copy outside PATH', () => {
    const deps = makeDeps({ isExecutable: (path) => path === '/opt/homebrew/bin/claude' });
    expect(findClaudeCli(deps)).toBe('/opt/homebrew/bin/claude');
  });

  it('returns null when nothing is found', () => {
    expect(findClaudeCli(makeDeps())).toBeNull();
  });
});

describe('serverSpecFromMcpConfig', () => {
  it('reads the newrelic-preflight entry by name, not the first server with --stdio', () => {
    const spec = serverSpecFromMcpConfig({
      mcpServers: {
        other: { command: '/bin/other', args: ['--stdio'] },
        'newrelic-preflight': { command: '/usr/local/bin/preflight', args: ['--stdio'] },
      },
    });
    expect(spec).toEqual(SPEC);
  });

  it.each([
    ['no mcpServers', {}],
    ['no preflight entry', { mcpServers: { other: { command: '/bin/other', args: [] } } }],
    ['a non-string command', { mcpServers: { 'newrelic-preflight': { command: 1, args: [] } } }],
    ['an empty command', { mcpServers: { 'newrelic-preflight': { command: '', args: [] } } }],
    [
      'non-string args',
      { mcpServers: { 'newrelic-preflight': { command: '/bin/p', args: ['--stdio', 2] } } },
    ],
    ['missing args', { mcpServers: { 'newrelic-preflight': { command: '/bin/p' } } }],
  ])('returns null for %s', (_label, config) => {
    expect(serverSpecFromMcpConfig(config as Record<string, unknown>)).toBeNull();
  });
});

describe('registerClaudeUserMcp', () => {
  it('removes any existing user-scope entry, then adds the server, as argv arrays', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    const result = registerClaudeUserMcp(
      SPEC,
      makeDeps({ findOnPath: () => '/usr/local/bin/claude', run }),
    );
    expect(result).toEqual({ status: 'registered', cliPath: '/usr/local/bin/claude' });
    expect(run.mock.calls).toEqual([
      ['/usr/local/bin/claude', ['mcp', 'remove', '--scope', 'user', 'newrelic-preflight']],
      [
        '/usr/local/bin/claude',
        [
          'mcp',
          'add',
          '--scope',
          'user',
          'newrelic-preflight',
          '--',
          '/usr/local/bin/preflight',
          '--stdio',
        ],
      ],
    ]);
  });

  it('still adds the server when the remove step fails because nothing was registered', () => {
    const run = jest.fn<ClaudeCliDeps['run']>((_cli, args) => {
      if (args[1] === 'remove') throw new Error('No MCP server found');
    });
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result.status).toBe('registered');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reports a failed add with the reason', () => {
    const run = jest.fn<ClaudeCliDeps['run']>((_cli, args) => {
      if (args[1] === 'add') throw new Error('claude exited 1');
    });
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result).toEqual({ status: 'failed', cliPath: '/bin/claude', reason: 'claude exited 1' });
  });

  it('runs nothing when the CLI is not found', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(registerClaudeUserMcp(SPEC, makeDeps({ run }))).toEqual({ status: 'cli-not-found' });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('removeClaudeUserMcp', () => {
  it('returns true when the CLI removed the entry', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(removeClaudeUserMcp(makeDeps({ findOnPath: () => '/bin/claude', run }))).toBe(true);
    expect(run).toHaveBeenCalledWith('/bin/claude', [
      'mcp',
      'remove',
      '--scope',
      'user',
      'newrelic-preflight',
    ]);
  });

  it('returns false when there was nothing to remove', () => {
    const run = jest.fn<ClaudeCliDeps['run']>(() => {
      throw new Error('No MCP server found');
    });
    expect(removeClaudeUserMcp(makeDeps({ findOnPath: () => '/bin/claude', run }))).toBe(false);
  });

  it('returns false without running anything when the CLI is not found', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(removeClaudeUserMcp(makeDeps({ run }))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('manualRegisterCommand', () => {
  it('prints the command a user can run by hand', () => {
    expect(manualRegisterCommand(SPEC)).toBe(
      'claude mcp add --scope user newrelic-preflight -- /usr/local/bin/preflight --stdio',
    );
  });
});
