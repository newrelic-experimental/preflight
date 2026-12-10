import { jest, describe, it, expect, beforeEach } from '@jest/globals';

jest.mock('node:child_process', () => ({
  execFileSync: jest.fn(),
}));

import * as childMod from 'node:child_process';

import { execCliBinary } from './exec-cli.js';

const mockedExecFileSync = (childMod as unknown as { execFileSync: jest.Mock }).execFileSync;

// The .cmd quoting and refusal rules are covered through the Copilot install tests in
// cli.test.ts, which run the real helper. These cover what the shared helper adds.
describe('execCliBinary timeout', () => {
  beforeEach(() => {
    mockedExecFileSync.mockReset();
  });

  it('adds no timeout unless one is asked for', () => {
    execCliBinary('/usr/local/bin/claude', ['mcp', 'list']);
    expect(mockedExecFileSync).toHaveBeenCalledWith('/usr/local/bin/claude', ['mcp', 'list'], {
      stdio: 'pipe',
    });
  });

  it('passes the timeout to an ordinary binary and to a .cmd shim', () => {
    execCliBinary('/usr/local/bin/claude', ['mcp', 'list'], { timeoutMs: 5000 });
    execCliBinary('C:\\npm\\claude.cmd', ['mcp', 'list'], { timeoutMs: 5000 });
    const [plain, cmd] = mockedExecFileSync.mock.calls as [unknown, unknown, { timeout: number }][];
    expect(plain[2]).toMatchObject({ timeout: 5000 });
    expect(cmd[2]).toMatchObject({ timeout: 5000, windowsVerbatimArguments: true });
  });
});
