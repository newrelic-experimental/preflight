import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { FIXTURE_ROOT } from '../../test/fixtures/platforms/platform-fixture.js';

// The installers refuse to write outside the process's real HOME, and jest
// cannot redirect the native home directory from inside a test, so each case
// runs the built CLI as a child process with HOME set to a temporary
// directory. That is the same binary `preflight install` runs for a user.
const INSTALLER_FIXTURES = join(FIXTURE_ROOT, '..', 'installers');
const CLI = join(FIXTURE_ROOT, '..', '..', '..', 'dist', 'index.js');

const describePosix = process.platform === 'win32' ? describe.skip : describe;

let root: string;
let home: string;
let project: string;
let bin: string;

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function seed(fixture: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(INSTALLER_FIXTURES, fixture), target);
}

function snapshot(paths: readonly string[]): Record<string, string> {
  return Object.fromEntries(paths.map((p) => [p, readFileSync(p, 'utf8')]));
}

/** VS Code's user directory under the temporary home, where the installer looks for it. */
function vsCodeUserDir(): string {
  return process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Code', 'User')
    : join(home, '.config', 'Code', 'User');
}

function install(...flags: string[]): void {
  expect(existsSync(CLI)).toBe(true);
  // `copilot` is not on this PATH, so no run reaches a real Copilot CLI.
  const result = spawnSync(process.execPath, [CLI, 'install', ...flags], {
    cwd: project,
    encoding: 'utf8',
    env: { HOME: home, PATH: bin },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-installer-home-')));
  home = join(root, 'home');
  project = join(root, 'project');
  bin = join(root, 'bin');
  for (const dir of [home, project, bin]) mkdirSync(dir, { recursive: true });
  // Kiro treats a missing collector as a blocking failure, so the install
  // checks for it on PATH.
  const collector = join(bin, 'preflight-collector');
  writeFileSync(collector, '#!/bin/sh\nexit 0\n');
  chmodSync(collector, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describePosix('preflight install --kiro against a temporary project', () => {
  const hooksFile = () => join(project, '.kiro', 'hooks', 'preflight-observability.json');

  it('writes the hook file with a pre and a post entry', () => {
    install('--kiro');

    const written = readJson(hooksFile());
    expect(written.version).toBe('v1');
    expect((written.hooks as Array<{ trigger: string }>).map((h) => h.trigger)).toEqual([
      'PreToolUse',
      'PostToolUse',
    ]);
  });

  it('changes nothing on a second run', () => {
    install('--kiro');
    const first = snapshot([hooksFile()]);
    install('--kiro');

    expect(snapshot([hooksFile()])).toEqual(first);
  });

  it('keeps the hooks a user already had', () => {
    seed('kiro-user-hooks.json', hooksFile());
    install('--kiro');
    install('--kiro');

    const names = (readJson(hooksFile()).hooks as Array<{ name: string }>).map((h) => h.name);
    expect(names).toEqual([
      'Lint on write',
      'Preflight: pre tool call',
      'Preflight: post tool call',
    ]);
  });
});

describePosix('preflight install --copilot against a temporary home', () => {
  const hooksFile = () => join(home, '.copilot', 'hooks', 'preflight.json');
  const mcpFile = () => join(vsCodeUserDir(), 'mcp.json');
  const settingsFile = () => join(vsCodeUserDir(), 'settings.json');

  function seedVsCodeUser(): void {
    seed('vscode-mcp.json', mcpFile());
    seed('vscode-settings.json', settingsFile());
  }

  it('writes the hook file and, when VS Code has a user directory, its MCP entry and log setting', () => {
    mkdirSync(vsCodeUserDir(), { recursive: true });
    install('--copilot');

    const hooks = readJson(hooksFile()).hooks as Record<string, Array<{ type: string }>>;
    expect(Object.keys(hooks).sort()).toEqual(['PostToolUse', 'PostToolUseFailure', 'PreToolUse']);
    expect(
      Object.values(hooks)
        .flat()
        .every((h) => h.type === 'command'),
    ).toBe(true);
    expect(Object.keys(readJson(mcpFile()).servers as object)).toEqual(['newrelic-preflight']);
    expect(readJson(settingsFile())['github.copilot.chat.agentDebugLog.fileLogging.enabled']).toBe(
      true,
    );
  });

  it('writes no VS Code file when the VS Code user directory does not exist', () => {
    install('--copilot');

    expect(existsSync(hooksFile())).toBe(true);
    expect(existsSync(mcpFile())).toBe(false);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it('changes nothing on a second run', () => {
    seedVsCodeUser();
    install('--copilot');
    const first = snapshot([hooksFile(), mcpFile(), settingsFile()]);
    install('--copilot');

    expect(snapshot([hooksFile(), mcpFile(), settingsFile()])).toEqual(first);
  });

  it('keeps the entries a user already had in all three files', () => {
    seed('copilot-user-hooks.json', hooksFile());
    seedVsCodeUser();
    install('--copilot');

    const hooksDoc = readJson(hooksFile());
    const hooks = hooksDoc.hooks as Record<string, Array<{ command: string }>>;
    expect(hooksDoc.team).toBe('keep-me');
    expect(hooks.SessionStart).toEqual([{ type: 'command', command: 'echo session-start' }]);
    expect(hooks.PreToolUse[0]).toEqual({
      type: 'command',
      command: 'echo audit-pre',
      powershell: 'echo audit-pre',
    });
    expect(hooks.PreToolUse).toHaveLength(2);

    expect(Object.keys(readJson(mcpFile()).servers as object).sort()).toEqual([
      'docs',
      'newrelic-preflight',
    ]);
    const settings = readJson(settingsFile());
    expect(settings['editor.fontSize']).toBe(14);
    expect(
      (settings['chat.hookFilesLocations'] as Record<string, boolean>)['/opt/team/hooks'],
    ).toBe(true);
  });
});

describePosix('preflight install --copilot --project against a temporary project', () => {
  it('writes the repository-level hook file with command entries', () => {
    install('--copilot', '--project');

    const file = join(project, '.github', 'hooks', 'preflight.json');
    const hooks = readJson(file).hooks as Record<string, Array<{ type: string; command: string }>>;
    expect(hooks.PreToolUse[0]?.type).toBe('command');
    expect(hooks.PreToolUse[0]?.command).toContain('preflight-collector pre-tool');
  });
});
