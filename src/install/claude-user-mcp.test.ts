import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('node:child_process', () => ({
  execFileSync: jest.fn(),
}));
jest.mock('./schedule.js', () => ({
  resolveNamedBinaryOnPath: jest.fn(() => null),
  isExecutableFile: jest.fn(() => false),
}));

import * as childMod from 'node:child_process';

import * as scheduleMod from './schedule.js';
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

  it.each([
    '/home/dev/.local/bin/claude',
    '/home/dev/.claude/local/claude',
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    '/home/dev/.npm-global/bin/claude',
  ])('finds a copy at %s', (location) => {
    expect(findClaudeCli(makeDeps({ isExecutable: (path) => path === location }))).toBe(location);
  });

  it('looks for claude.exe on Windows', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const found = findClaudeCli(
        makeDeps({ isExecutable: (path) => path.endsWith('claude.exe') }),
      );
      expect(found).toMatch(/claude\.exe$/);
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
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

const ADD_ARGS = [
  'mcp',
  'add',
  '--scope',
  'user',
  'newrelic-preflight',
  '--',
  '/usr/local/bin/preflight',
  '--stdio',
];
const REMOVE_ARGS = ['mcp', 'remove', '--scope', 'user', 'newrelic-preflight'];

function alreadyExistsError(): Error {
  return Object.assign(new Error('Command failed: claude mcp add'), {
    stderr: Buffer.from('MCP server newrelic-preflight already exists in user config'),
  });
}

describe('registerClaudeUserMcp', () => {
  it('registers a new server with a single CLI call, as an argv array', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    const result = registerClaudeUserMcp(
      SPEC,
      makeDeps({ findOnPath: () => '/usr/local/bin/claude', run }),
    );
    expect(result).toEqual({ status: 'registered', cliPath: '/usr/local/bin/claude' });
    expect(run.mock.calls).toEqual([['/usr/local/bin/claude', ADD_ARGS]]);
  });

  it('replaces an existing entry when the CLI says the name is already registered', () => {
    const run = jest.fn<ClaudeCliDeps['run']>((_cli, args) => {
      if (args[1] === 'add' && run.mock.calls.length === 1) throw alreadyExistsError();
    });
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result).toEqual({ status: 'registered', cliPath: '/bin/claude' });
    expect(run.mock.calls).toEqual([
      ['/bin/claude', ADD_ARGS],
      ['/bin/claude', REMOVE_ARGS],
      ['/bin/claude', ADD_ARGS],
    ]);
  });

  it('recognizes the already-registered message in the error text when there is no stderr', () => {
    const run = jest.fn<ClaudeCliDeps['run']>(() => {
      if (run.mock.calls.length === 1) {
        throw new Error('MCP server newrelic-preflight already exists in user config');
      }
    });
    expect(
      registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run })).status,
    ).toBe('registered');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('leaves an existing entry alone when the add fails for any other reason', () => {
    const run = jest.fn<ClaudeCliDeps['run']>(() => {
      throw new Error('spawnSync claude ETIMEDOUT');
    });
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result).toEqual({
      status: 'failed',
      cliPath: '/bin/claude',
      reason: 'spawnSync claude ETIMEDOUT',
      removedExisting: false,
    });
    expect(run.mock.calls).toEqual([['/bin/claude', ADD_ARGS]]);
  });

  it('says the old entry is gone when replacing it fails after the remove', () => {
    // An in-memory stand-in for the user-scope store, so the test pins the final state.
    let entry: string | null = 'old command';
    let adds = 0;
    const run = jest.fn<ClaudeCliDeps['run']>((_cli, args) => {
      if (args[1] === 'remove') {
        if (entry === null) throw new Error('No MCP server named');
        entry = null;
        return;
      }
      adds += 1;
      if (entry !== null) throw alreadyExistsError();
      if (adds > 1) throw new Error('spawnSync claude ETIMEDOUT');
      entry = 'new command';
    });
    // First add collides, remove succeeds, second add times out.
    entry = 'old command';
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result).toMatchObject({ status: 'failed', removedExisting: true });
    expect(entry).toBeNull();
  });

  it('does not claim the old entry was removed when the remove itself fails', () => {
    const run = jest.fn<ClaudeCliDeps['run']>((_cli, args) => {
      if (args[1] === 'add') throw alreadyExistsError();
      throw new Error('claude exited 1');
    });
    const result = registerClaudeUserMcp(SPEC, makeDeps({ findOnPath: () => '/bin/claude', run }));
    expect(result).toMatchObject({ status: 'failed', removedExisting: false });
  });

  it('runs nothing when the CLI is not found', () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(registerClaudeUserMcp(SPEC, makeDeps({ run }))).toEqual({ status: 'cli-not-found' });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('removeClaudeUserMcp', () => {
  it("returns 'removed' when the CLI removed the entry", () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(removeClaudeUserMcp(makeDeps({ findOnPath: () => '/bin/claude', run }))).toBe('removed');
    expect(run).toHaveBeenCalledWith('/bin/claude', REMOVE_ARGS);
  });

  it("returns 'not-registered' when there was nothing to remove", () => {
    const run = jest.fn<ClaudeCliDeps['run']>(() => {
      throw new Error('No MCP server found');
    });
    expect(removeClaudeUserMcp(makeDeps({ findOnPath: () => '/bin/claude', run }))).toBe(
      'not-registered',
    );
  });

  it("returns 'cli-not-found' without running anything when the CLI is not found", () => {
    const run = jest.fn<ClaudeCliDeps['run']>();
    expect(removeClaudeUserMcp(makeDeps({ run }))).toBe('cli-not-found');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('manualRegisterCommand', () => {
  it('prints the command a user can run by hand', () => {
    expect(manualRegisterCommand(SPEC)).toBe(
      'claude mcp add --scope user newrelic-preflight -- /usr/local/bin/preflight --stdio',
    );
  });

  it('quotes a path with a space so it pastes as one argument', () => {
    expect(
      manualRegisterCommand({ command: '/Users/Jane Doe/bin/preflight', args: ['--stdio'] }),
    ).toBe(
      "claude mcp add --scope user newrelic-preflight -- '/Users/Jane Doe/bin/preflight' --stdio",
    );
  });

  it('escapes a single quote inside a path', () => {
    expect(manualRegisterCommand({ command: "/opt/it's/preflight", args: [] })).toContain(
      "'/opt/it'\\''s/preflight'",
    );
  });
});

describe('default wiring', () => {
  const mockedExec = (childMod as unknown as { execFileSync: jest.Mock }).execFileSync;
  const mockedSchedule = scheduleMod as unknown as {
    resolveNamedBinaryOnPath: jest.Mock;
    isExecutableFile: jest.Mock;
  };

  beforeEach(() => {
    mockedExec.mockReset();
    mockedSchedule.resolveNamedBinaryOnPath.mockReset().mockReturnValue(null);
    mockedSchedule.isExecutableFile.mockReset().mockReturnValue(false);
  });

  it('finds claude on PATH and spawns the add with a timeout', () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue('/x/claude');
    expect(registerClaudeUserMcp(SPEC)).toEqual({ status: 'registered', cliPath: '/x/claude' });
    expect(mockedSchedule.resolveNamedBinaryOnPath).toHaveBeenCalledWith('claude');
    expect(mockedExec.mock.calls).toEqual([
      ['/x/claude', ADD_ARGS, { stdio: 'pipe', timeout: 30000 }],
    ]);
  });

  it('falls back to probing install locations with the shared executable check', () => {
    mockedSchedule.resolveNamedBinaryOnPath.mockReturnValue(null);
    mockedSchedule.isExecutableFile.mockImplementation((path: unknown) =>
      String(path).endsWith('/usr/local/bin/claude'),
    );
    expect(registerClaudeUserMcp(SPEC).status).toBe('registered');
    expect(mockedExec.mock.calls[0][0]).toBe('/usr/local/bin/claude');
  });

  it('spawns nothing when the CLI is nowhere', () => {
    expect(registerClaudeUserMcp(SPEC)).toEqual({ status: 'cli-not-found' });
    expect(mockedExec).not.toHaveBeenCalled();
  });
});
