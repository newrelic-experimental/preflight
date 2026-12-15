/**
 * What the manual platform scripts share: the one-turn prompt, and the hooks
 * file and argv that make Kiro CLI or Copilot CLI run that turn with a given
 * command on each hook event.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PROMPT =
  "Create a file named greeting.txt containing 'hello world'. Then edit it, replacing 'world' with 'preflight'. Then list the files in this directory. One sentence report.";
export const TURN_TIMEOUT_MS = 5 * 60_000;

/** The argv and extra environment of one headless turn. */
export interface Run {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Hook event name to the shell command the tool runs on it. */
export type HookCommands = Readonly<Record<string, string>>;

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function toolVersion(binary: string): string {
  const out = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  if (out.error || out.status !== 0) return 'unavailable';
  return (out.stdout.split('\n')[0] ?? '').trim();
}

/** Writes a project-local Kiro agent running `hooks` and returns the turn that uses it. */
export function prepareKiro(
  project: string,
  name: string,
  hooks: HookCommands,
  engineArgs: readonly string[] = [],
): Run {
  writeJson(join(project, '.kiro', 'agents', `${name}.json`), {
    name,
    // Without a tool list the agent has no tools and the turn records only session events.
    tools: ['*'],
    hooks: Object.fromEntries(
      Object.entries(hooks).map(([event, command]) => [event, [{ command }]]),
    ),
  });
  return {
    args: ['chat', '--no-interactive', '--trust-all-tools', ...engineArgs, '--agent', name, PROMPT],
    env: {},
  };
}

/**
 * Writes Copilot hooks into a scratch COPILOT_HOME (user level) or the project
 * (repository level, where the command goes under `bash`) and returns the turn.
 */
export function prepareCopilot(
  root: string,
  project: string,
  name: string,
  location: 'user' | 'repo',
  hooks: HookCommands,
): Run {
  const copilotHome = join(root, 'copilot-home');
  const file =
    location === 'user'
      ? join(copilotHome, 'hooks', `${name}.json`)
      : join(project, '.github', 'hooks', `${name}.json`);
  mkdirSync(copilotHome, { recursive: true });
  writeJson(file, {
    version: 1,
    hooks: Object.fromEntries(
      Object.entries(hooks).map(([event, command]) => [
        event,
        [location === 'user' ? { type: 'command', command } : { type: 'command', bash: command }],
      ]),
    ),
  });
  return {
    args: ['-p', PROMPT, '--no-ask-user'],
    env: { COPILOT_HOME: copilotHome, COPILOT_ALLOW_ALL: 'true' },
  };
}
