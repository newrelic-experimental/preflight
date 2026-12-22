import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { runInstallCli } from './cli.js';

// Failure and permission cases for `install --kiro` and `install --copilot`,
// run in process against the temporary HOME that test/support/isolated-home.setup.ts
// points os.homedir() at, with a fake PATH. The happy path, idempotence and merge
// cases live in installers-sandbox-home.test.ts.

const describePosix = process.platform === 'win32' ? describe.skip : describe;

function seedFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

describePosix('install refusals and file mode against a sandbox HOME', () => {
  let home: string;
  let project: string;
  let sandbox: string;
  let binDir: string;
  let baseline: Set<string>;
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;

  const kiroFile = (): string => join(project, '.kiro', 'hooks', 'preflight-observability.json');
  const copilotFile = (): string => join(home, '.copilot', 'hooks', 'preflight.json');
  const modeOf = (path: string): number => statSync(path).mode & 0o777;

  beforeEach(() => {
    home = homedir();
    baseline = new Set(readdirSync(home));
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'nr-install-sandbox-')));
    project = realpathSync(mkdtempSync(join(home, 'project-')));
    binDir = join(sandbox, 'bin');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['preflight', 'preflight-collector']) {
      writeFileSync(join(binDir, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(binDir, name), 0o755);
    }
    process.env.PATH = binDir;
    process.chdir(project);

    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${String(code)})`);
    }) as never);
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.chdir(savedCwd);
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    if (!baseline.has('.copilot')) rmSync(join(home, '.copilot'), { recursive: true, force: true });
  });

  it('writes the Kiro hook file with mode 0600', async () => {
    await runInstallCli(['install', '--kiro']);

    expect(modeOf(kiroFile())).toBe(0o600);
  });

  it('writes the Copilot hook file with mode 0600', async () => {
    await runInstallCli(['install', '--copilot']);

    expect(modeOf(copilotFile())).toBe(0o600);
  });

  it('refuses a malformed Kiro hook file and leaves it untouched', async () => {
    seedFile(kiroFile(), '{ "hooks": [ not json');

    await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

    expect(readFileSync(kiroFile(), 'utf-8')).toBe('{ "hooks": [ not json');
  });

  it('refuses an empty Kiro hook file and leaves it untouched', async () => {
    seedFile(kiroFile(), '');

    await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

    expect(readFileSync(kiroFile(), 'utf-8')).toBe('');
  });

  it('writes no Kiro file when preflight-collector is not on PATH', async () => {
    process.env.PATH = join(sandbox, 'empty');

    await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

    expect(readdirSync(project)).toEqual([]);
  });

  it('refuses a malformed Copilot hook file and leaves it untouched', async () => {
    seedFile(copilotFile(), '{ nope');

    await expect(runInstallCli(['install', '--copilot'])).rejects.toThrow();

    expect(readFileSync(copilotFile(), 'utf-8')).toBe('{ nope');
  });

  it('refuses a Copilot hook file with an unexpected shape and leaves it untouched', async () => {
    const bad = JSON.stringify({ version: 1, hooks: { PreToolUse: 'not-an-array' } });
    seedFile(copilotFile(), bad);

    await expect(runInstallCli(['install', '--copilot'])).rejects.toThrow();

    expect(readFileSync(copilotFile(), 'utf-8')).toBe(bad);
  });
});
