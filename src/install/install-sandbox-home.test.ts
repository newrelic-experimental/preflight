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
import { basename, join } from 'node:path';

import { runInstallCli } from './cli.js';

// Runs the real `install --kiro` and `install --copilot` commands against the
// temporary HOME that test/support/isolated-home.setup.ts points os.homedir()
// at, with a fake PATH, so nothing outside the sandbox is touched.

const describePosix = process.platform === 'win32' ? describe.skip : describe;

const ENV_KEYS = [
  'PATH',
  'XDG_CONFIG_HOME',
  'NEW_RELIC_LICENSE_KEY',
  'NEW_RELIC_ACCOUNT_ID',
] as const;

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full.slice(root.length + 1));
    }
  };
  walk(root);
  return out.sort();
}

function writeFixture(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

function readText(path: string): string {
  return readFileSync(path, 'utf-8');
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readText(path)) as Record<string, unknown>;
}

describePosix('install helpers against a sandbox HOME', () => {
  let sandbox: string;
  let home: string;
  let project: string;
  let binDir: string;
  let baseline: Set<string>;
  const savedEnv: Record<string, string | undefined> = {};
  const savedCwd = process.cwd();
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    home = homedir();
    expect(home.startsWith(realpathSync(tmpdir())) || home.startsWith(tmpdir())).toBe(true);
    baseline = new Set(readdirSync(home));
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'nr-install-sandbox-')));
    project = realpathSync(mkdtempSync(join(home, 'project-')));
    binDir = join(sandbox, 'bin');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['preflight', 'preflight-collector']) {
      const bin = join(binDir, name);
      writeFileSync(bin, '#!/bin/sh\nexit 0\n');
      chmodSync(bin, 0o755);
    }

    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.PATH = binDir;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.NEW_RELIC_LICENSE_KEY;
    delete process.env.NEW_RELIC_ACCOUNT_ID;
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
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(sandbox, { recursive: true, force: true });
    for (const name of readdirSync(home)) {
      if (!baseline.has(name)) rmSync(join(home, name), { recursive: true, force: true });
    }
    rmSync(join(home, '.config', 'Code'), { recursive: true, force: true });
    rmSync(join(home, 'Library', 'Application Support', 'Code'), { recursive: true, force: true });
  });

  // Files under HOME and the fake bin dir that the install added, relative to HOME.
  function written(): string[] {
    const projectRel = basename(project);
    return listFiles(home)
      .filter((f) => f.startsWith(projectRel) || !baseline.has(f.split('/')[0] ?? ''))
      .map((f) => (f.startsWith(projectRel) ? f.replace(projectRel, '<project>') : f));
  }

  describe('install --kiro', () => {
    const hooksFile = (): string => join(project, '.kiro', 'hooks', 'preflight-observability.json');
    const userHook = {
      name: 'Lint on save',
      trigger: 'FileSave',
      action: { type: 'command', command: 'npm run lint' },
    };

    it('writes only the workspace hook file on a clean sandbox', async () => {
      await runInstallCli(['install', '--kiro']);

      expect(written()).toEqual(['<project>/.kiro/hooks/preflight-observability.json']);
      const hooks = readJson(hooksFile()).hooks as Array<{ name: string; trigger: string }>;
      expect(hooks.map((h) => [h.name, h.trigger])).toEqual([
        ['Preflight: pre tool call', 'PreToolUse'],
        ['Preflight: post tool call', 'PostToolUse'],
      ]);
      expect(statSync(hooksFile()).mode & 0o777).toBe(0o600);
    });

    it('leaves the file byte for byte unchanged on a second run', async () => {
      await runInstallCli(['install', '--kiro']);
      const first = readText(hooksFile());
      await runInstallCli(['install', '--kiro']);

      expect(readText(hooksFile())).toBe(first);
    });

    it('keeps a pre-existing user hook and unrelated keys, in order', async () => {
      writeFixture(
        hooksFile(),
        JSON.stringify({ version: 'v1', owner: 'me', hooks: [userHook] }, null, 2),
      );

      await runInstallCli(['install', '--kiro']);

      const merged = readJson(hooksFile());
      expect(merged.owner).toBe('me');
      const hooks = merged.hooks as Array<{ name: string }>;
      expect(hooks.map((h) => h.name)).toEqual([
        'Lint on save',
        'Preflight: pre tool call',
        'Preflight: post tool call',
      ]);
      expect(hooks[0]).toEqual(userHook);
    });

    it('keeps the user hook and adds no duplicates across repeated runs', async () => {
      writeFixture(hooksFile(), JSON.stringify({ version: 'v1', hooks: [userHook] }));

      await runInstallCli(['install', '--kiro']);
      const first = readText(hooksFile());
      await runInstallCli(['install', '--kiro']);

      expect(readText(hooksFile())).toBe(first);
      expect((readJson(hooksFile()).hooks as unknown[]).length).toBe(3);
    });

    it('refuses a malformed existing file and leaves it untouched', async () => {
      writeFixture(hooksFile(), '{ "hooks": [ not json');

      await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

      expect(readText(hooksFile())).toBe('{ "hooks": [ not json');
    });

    it('treats an empty existing file as malformed and leaves it untouched', async () => {
      writeFixture(hooksFile(), '');

      await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

      expect(readText(hooksFile())).toBe('');
    });

    it('refuses to install when preflight-collector is not on PATH', async () => {
      process.env.PATH = join(sandbox, 'empty');

      await expect(runInstallCli(['install', '--kiro'])).rejects.toThrow('process.exit(1)');

      expect(written()).toEqual([]);
    });
  });

  describe('install --copilot', () => {
    const hooksFile = (): string => join(home, '.copilot', 'hooks', 'preflight.json');
    const userHook = { type: 'command', command: 'echo audit', powershell: 'echo audit' };
    const preflightEntries = (file: Record<string, unknown>, event: string): unknown[] =>
      ((file.hooks as Record<string, unknown[]>)[event] ?? []).filter((e) =>
        JSON.stringify(e).includes('preflight-collector'),
      );

    it('writes only the user hooks file when no copilot CLI or VS Code is present', async () => {
      await runInstallCli(['install', '--copilot']);

      expect(written()).toEqual(['.copilot/hooks/preflight.json']);
      const file = readJson(hooksFile());
      expect(file.version).toBe(1);
      for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
        const entries = preflightEntries(file, event) as Array<{ type: string; command: string }>;
        expect(entries).toHaveLength(1);
        expect(entries[0]?.type).toBe('command');
        expect(entries[0]?.command).toContain(join(binDir, 'preflight-collector'));
        expect(entries[0]?.command).toContain('NEW_RELIC_AI_PLATFORM=copilot');
      }
      expect(statSync(hooksFile()).mode & 0o777).toBe(0o600);
    });

    it('leaves the file byte for byte unchanged on a second run', async () => {
      await runInstallCli(['install', '--copilot']);
      const first = readText(hooksFile());
      await runInstallCli(['install', '--copilot']);

      expect(readText(hooksFile())).toBe(first);
    });

    it('keeps pre-existing user entries ahead of the Preflight entry, with unrelated keys', async () => {
      writeFixture(
        hooksFile(),
        JSON.stringify({
          version: 1,
          note: 'mine',
          hooks: { PreToolUse: [userHook], SessionStart: [userHook] },
        }),
      );

      await runInstallCli(['install', '--copilot']);

      const merged = readJson(hooksFile());
      expect(merged.note).toBe('mine');
      const hooks = merged.hooks as Record<string, unknown[]>;
      expect(hooks.SessionStart).toEqual([userHook]);
      expect(hooks.PreToolUse?.[0]).toEqual(userHook);
      expect(hooks.PreToolUse).toHaveLength(2);
      expect(preflightEntries(merged, 'PreToolUse')).toHaveLength(1);
    });

    it('does not duplicate entries when run again over a merged file', async () => {
      writeFixture(hooksFile(), JSON.stringify({ version: 1, hooks: { PostToolUse: [userHook] } }));

      await runInstallCli(['install', '--copilot']);
      const first = readText(hooksFile());
      await runInstallCli(['install', '--copilot']);

      expect(readText(hooksFile())).toBe(first);
      expect((readJson(hooksFile()).hooks as Record<string, unknown[]>).PostToolUse).toHaveLength(
        2,
      );
    });

    it('refuses a malformed existing file and leaves it untouched', async () => {
      writeFixture(hooksFile(), '{ nope');

      await expect(runInstallCli(['install', '--copilot'])).rejects.toThrow();

      expect(readText(hooksFile())).toBe('{ nope');
    });

    it('refuses an existing file with an unexpected shape and leaves it untouched', async () => {
      const bad = JSON.stringify({ version: 1, hooks: { PreToolUse: 'not-an-array' } });
      writeFixture(hooksFile(), bad);

      await expect(runInstallCli(['install', '--copilot'])).rejects.toThrow();

      expect(readText(hooksFile())).toBe(bad);
    });

    it('writes to the project hooks file instead of HOME with --project', async () => {
      await runInstallCli(['install', '--copilot', '--project']);

      expect(written()).toEqual(['<project>/.github/hooks/preflight.json']);
    });

    it('registers VS Code files under the sandbox HOME only when the user directory exists', async () => {
      const userDir =
        process.platform === 'darwin'
          ? join(home, 'Library', 'Application Support', 'Code', 'User')
          : join(home, '.config', 'Code', 'User');
      mkdirSync(userDir, { recursive: true });
      const settings = { 'editor.fontSize': 14, 'chat.hookFilesLocations': { '/keep/me': true } };
      writeFixture(join(userDir, 'settings.json'), JSON.stringify(settings));
      writeFixture(
        join(userDir, 'mcp.json'),
        JSON.stringify({ servers: { other: { type: 'stdio', command: 'x', args: [] } } }),
      );

      await runInstallCli(['install', '--copilot']);
      const firstSettings = readText(join(userDir, 'settings.json'));
      const firstMcp = readText(join(userDir, 'mcp.json'));
      await runInstallCli(['install', '--copilot']);

      expect(readText(join(userDir, 'settings.json'))).toBe(firstSettings);
      expect(readText(join(userDir, 'mcp.json'))).toBe(firstMcp);
      const mergedSettings = readJson(join(userDir, 'settings.json'));
      expect(mergedSettings['editor.fontSize']).toBe(14);
      expect(mergedSettings['chat.hookFilesLocations']).toMatchObject({ '/keep/me': true });
      const servers = readJson(join(userDir, 'mcp.json')).servers as Record<string, unknown>;
      expect(Object.keys(servers)).toContain('other');
      expect(Object.keys(servers).length).toBe(2);
    });
  });
});
