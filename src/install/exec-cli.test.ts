import { jest, describe, it, expect, beforeEach } from '@jest/globals';

jest.mock('node:child_process', () => ({
  execFileSync: jest.fn(),
}));

import * as childMod from 'node:child_process';

import { execCliBinary } from './exec-cli.js';

const mockedExecFileSync = (childMod as unknown as { execFileSync: jest.Mock }).execFileSync;

describe('execCliBinary', () => {
  beforeEach(() => {
    mockedExecFileSync.mockReset();
  });

  it('runs an ordinary binary with an argv array and no shell', () => {
    execCliBinary('/usr/local/bin/claude', ['mcp', 'list']);
    expect(mockedExecFileSync).toHaveBeenCalledWith('/usr/local/bin/claude', ['mcp', 'list'], {
      stdio: 'pipe',
    });
  });

  it('passes a timeout through when one is given', () => {
    execCliBinary('/usr/local/bin/claude', ['mcp', 'list'], { timeoutMs: 5000 });
    expect(mockedExecFileSync).toHaveBeenCalledWith('/usr/local/bin/claude', ['mcp', 'list'], {
      stdio: 'pipe',
      timeout: 5000,
    });
  });

  it('runs a .cmd shim through cmd.exe with every argument double-quoted', () => {
    execCliBinary('C:\\npm\\claude.cmd', ['mcp', 'add', 'my server'], { timeoutMs: 5000 });
    const [file, args, options] = mockedExecFileSync.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(file).toMatch(/cmd(\.exe)?$/i);
    expect(args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
    // cmd /s /c strips one outer pair of quotes, so the whole command is wrapped in another.
    expect(args[4]).toBe('""C:\\npm\\claude.cmd" "mcp" "add" "my server""');
    expect(options).toMatchObject({
      stdio: 'pipe',
      windowsVerbatimArguments: true,
      timeout: 5000,
    });
  });

  it('refuses an argument cmd.exe cannot quote safely', () => {
    expect(() => execCliBinary('C:\\npm\\claude.cmd', ['--env', 'A=%PATH%'])).toThrow(
      /cannot quote/,
    );
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });
});
